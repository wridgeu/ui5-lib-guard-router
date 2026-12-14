import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import ts from "typescript";
import rootPackage from "../package.json" with { type: "json" };
import { npmArgs } from "./npm-command.mjs";
import { sameResolvedPath, verifyInstalledPackageMaps, verifyTsServerDefinitions } from "./package-map-checks.mjs";
import { isPlainObject } from "./upstream-parity-manifest-utils.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const libDir = path.join(repoRoot, "packages", "lib");
const libDistDir = path.join(libDir, "dist");
const demoAppDir = path.join(repoRoot, "packages", "demo-app");
const ui5CliBin = path.join(repoRoot, "node_modules", "@ui5", "cli", "bin", "ui5.cjs");

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string }} options
 */
function run(command, args, options = {}) {
	execFileSync(command, args, {
		cwd: repoRoot,
		shell: false,
		stdio: "inherit",
		...options,
	});
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string }} options
 */
function runAndCapture(command, args, options = {}) {
	return execFileSync(command, args, {
		cwd: repoRoot,
		encoding: "utf8",
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	}).trim();
}

/**
 * Run a command and return combined stdout and stderr, throwing on non-zero exit.
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string }} options
 * @returns {string}
 */
function runAndCaptureCombined(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: repoRoot,
		encoding: "utf8",
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	});
	const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		throw new Error(`Command failed (${String(result.status)}): ${command} ${args.join(" ")}\n${combined}`);
	}
	return combined;
}
/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function exists(targetPath) {
	try {
		await access(targetPath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Find an available TCP port on localhost.
 * @returns {Promise<number>}
 */
function getFreePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close(() => reject(new Error("Could not determine free port")));
				return;
			}
			const { port } = address;
			server.close(() => resolve(port));
		});
	});
}

/**
 * Resolve the first matching module path from an isolated consumer project.
 * @param {string} consumerDir
 * @param {string[]} candidates
 * @param {string} label
 * @returns {string}
 */
function resolveConsumerModule(consumerDir, candidates, label) {
	const consumerRequire = createRequire(path.join(consumerDir, "package.json"));
	for (const candidate of candidates) {
		try {
			return consumerRequire.resolve(candidate);
		} catch {
			// Try next candidate.
		}
	}
	throw new Error(`Could not locate ${label} in ${consumerDir}`);
}

/**
 * Resolve `tsserver.js` from an isolated consumer project's installed TypeScript package,
 * supporting both hoisted and nested `@typescript/old` layouts.
 * @param {string} consumerDir
 * @returns {string}
 */
function resolveConsumerTsServer(consumerDir) {
	try {
		return resolveConsumerModule(
			consumerDir,
			["typescript/lib/tsserver.js", "@typescript/old/lib/tsserver.js"],
			"tsserver.js",
		);
	} catch {
		const consumerRequire = createRequire(path.join(consumerDir, "package.json"));
		const tsPkgRequire = createRequire(consumerRequire.resolve("typescript/package.json"));
		return tsPkgRequire.resolve("@typescript/old/lib/tsserver.js");
	}
}

/**
 * Resolve a CLI binary declared in an installed package's `package.json` `bin` field.
 * Works even when the package restricts subpath imports via `exports` (as `@typescript/native` does).
 * @param {string} consumerDir
 * @param {string} packageName
 * @param {string[]} binNames
 * @returns {string}
 */
function resolveConsumerPackageBin(consumerDir, packageName, binNames) {
	const consumerRequire = createRequire(path.join(consumerDir, "package.json"));
	const pkgJsonPath = consumerRequire.resolve(`${packageName}/package.json`);
	/** @type {unknown} */
	const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
	if (!isPlainObject(pkgJson)) {
		throw new Error(`Invalid package.json at ${pkgJsonPath}`);
	}
	const bin = pkgJson.bin;
	if (typeof bin === "string") {
		return path.resolve(path.dirname(pkgJsonPath), bin);
	}
	if (isPlainObject(bin)) {
		for (const name of binNames) {
			if (typeof bin[name] === "string") {
				return path.resolve(path.dirname(pkgJsonPath), bin[name]);
			}
		}
	}
	throw new Error(`Could not locate bin (${binNames.join(", ")}) for ${packageName} in ${consumerDir}`);
}

/**
 * Resolve the TypeScript 6 compiler CLI from an isolated consumer project.
 * @param {string} consumerDir
 * @returns {string}
 */
function resolveConsumerTsc6(consumerDir) {
	return resolveConsumerPackageBin(consumerDir, "typescript", ["tsc", "tsc6"]);
}

/**
 * Resolve the TypeScript 7 (`@typescript/native`) compiler CLI from an isolated consumer project.
 * @param {string} consumerDir
 * @returns {string}
 */
function resolveConsumerTsc7(consumerDir) {
	return resolveConsumerPackageBin(consumerDir, "@typescript/native", ["tsc"]);
}

/**
 * Parse `index.d.ts` with the TypeScript AST and return its declared ambient module names
 * and the `#types/*` specifiers each module re-exports from.
 * @param {string} filePath
 * @param {string} content
 * @returns {Map<string, string[]>}
 */
function parseAmbientIndexDeclarations(filePath, content) {
	const sourceFile = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	/** @type {Map<string, string[]>} */
	const declared = new Map();
	for (const statement of sourceFile.statements) {
		if (
			ts.isModuleDeclaration(statement) &&
			ts.isStringLiteral(statement.name) &&
			statement.body &&
			ts.isModuleBlock(statement.body)
		) {
			/** @type {string[]} */
			const specifiers = [];
			for (const inner of statement.body.statements) {
				if (
					ts.isExportDeclaration(inner) &&
					inner.moduleSpecifier &&
					ts.isStringLiteral(inner.moduleSpecifier)
				) {
					specifiers.push(inner.moduleSpecifier.text);
				}
			}
			declared.set(statement.name.text, specifiers);
		}
	}
	return declared;
}

/**
 * Find 1-based line and offset of a substring inside source text.
 * @param {string} content
 * @param {string} lineAnchor
 * @param {string} symbol
 * @returns {{ line: number; offset: number }}
 */
function locateSymbol(content, lineAnchor, symbol) {
	const lines = content.split("\n");
	const lineIndex = lines.findIndex((line) => line.includes(lineAnchor));
	if (lineIndex === -1) {
		throw new Error(`Could not find line anchor "${lineAnchor}" in consumer fixture`);
	}
	const symbolIndex = lines[lineIndex].indexOf(symbol);
	if (symbolIndex === -1) {
		throw new Error(`Could not find symbol "${symbol}" on line "${lines[lineIndex]}"`);
	}
	return { line: lineIndex + 1, offset: symbolIndex + 1 };
}

/**
 * Run TypeScript typechecking, map portability validation, independent repacking, and tsserver Go-to-Definition checks
 * against an isolated tarball install of the native UI5 build output.
 * @param {{ tempDir: string; tarballPath: string; nativeManifestBytes: Buffer; npmCommand: string; npmBaseArgs: string[] }} context
 */
async function verifyTypeScriptConsumer({ tempDir, tarballPath, nativeManifestBytes, npmCommand, npmBaseArgs }) {
	const tsDir = path.join(tempDir, "ts-consumer");
	await mkdir(tsDir, { recursive: true });

	await writeFile(
		path.join(tsDir, "package.json"),
		`${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`,
	);
	await writeFile(
		path.join(tsDir, "tsconfig.json"),
		`${JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "ES2022",
					moduleResolution: "Bundler",
					strict: true,
					// @openui5/types uses the jQuery and QUnit globals without referencing their types.
					types: ["@openui5/types", "jquery", "qunit", "ui5-lib-guard-router"],
				},
				include: ["consumer.ts"],
			},
			null,
			2,
		)}\n`,
	);

	const consumerContent = [
		'import Router from "ui5/guard/router/Router";',
		'import library from "ui5/guard/router/library";',
		'import NavigationOutcome from "ui5/guard/router/NavigationOutcome";',
		'import type UIComponent from "sap/ui/core/UIComponent";',
		"import type {",
		"\tGuardContext,",
		"\tGuardFn,",
		"\tGuardRedirect,",
		"\tGuardResult,",
		"\tGuardRouter,",
		"\tGuardRouterConfig,",
		"\tGuardRouterOptions,",
		"\tInheritance,",
		"\tLeaveGuardFn,",
		"\tNavigationResult,",
		"\tRouteGuardConfig,",
		"\tUnknownRouteRegistrationPolicy,",
		'} from "ui5/guard/router/types";',
		"",
		"type Assert<T extends true> = T;",
		"type AssertFalse<T extends false> = T;",
		"type IsAny<T> = 0 extends 1 & T ? true : false;",
		"",
		"type _routerIsTyped = AssertFalse<IsAny<typeof Router>>;",
		"type _navigationOutcomeIsTyped = AssertFalse<IsAny<typeof NavigationOutcome>>;",
		"type _libraryIsTyped = AssertFalse<IsAny<typeof library>>;",
		"type _routerInstanceMatches = Assert<InstanceType<typeof Router> extends GuardRouter ? true : false>;",
		"type _navigationResultStatusMatches = Assert<NavigationResult['status'] extends (typeof NavigationOutcome)[keyof typeof NavigationOutcome] ? true : false>;",
		"",
		"declare const context: GuardContext;",
		"declare const args: ConstructorParameters<typeof Router>;",
		"const enterGuard: GuardFn = (guardContext) => {",
		'\tconst redirect: GuardRedirect = { route: guardContext.toRoute || "home" };',
		"\tconst result: GuardResult = redirect;",
		"\treturn result;",
		"};",
		"const leaveGuard: LeaveGuardFn = (guardContext) => guardContext.fromRoute !== guardContext.toRoute;",
		"const config: RouteGuardConfig = { beforeEnter: enterGuard, beforeLeave: leaveGuard };",
		'const settlement: NavigationResult = { status: NavigationOutcome.Committed, route: "", hash: "" };',
		"const router: GuardRouter = new Router(...args);",
		'const meta: Readonly<Record<string, unknown>> = router.getRouteMeta("home");',
		'router.setRouteMeta("home", { requiresAuth: true });',
		'const inheritance: Inheritance = "pattern-tree";',
		'const policy: UnknownRouteRegistrationPolicy = "warn";',
		"const opts: GuardRouterOptions = { inheritance, unknownRouteRegistration: policy };",
		"const toMeta: Readonly<Record<string, unknown>> = context.toMeta;",
		"const fromMeta: Readonly<Record<string, unknown>> = context.fromMeta;",
		"const owner: UIComponent | undefined = context.ownerComponent;",
		'const routerConfig: GuardRouterConfig = { async: true, viewType: "XML", guardRouter: opts };',
		"const configuredRouter: GuardRouter = new Router([], routerConfig);",
		"const routerInstance = new Router([], routerConfig);",
		'routerInstance.addRouteGuard("home", enterGuard);',
		"void routerInstance.navigationSettled();",
		'router.addRouteGuard("home", enterGuard);',
		"void router.navigationSettled();",
		"void context;",
		"void config;",
		"void settlement;",
		"void Router;",
		"void NavigationOutcome;",
		"void library;",
		"void enterGuard;",
		"void leaveGuard;",
		"void router;",
		"void meta;",
		"void opts;",
		"void toMeta;",
		"void fromMeta;",
		"void owner;",
		"void configuredRouter;",
		"",
	].join("\n");

	const consumerFile = path.join(tsDir, "consumer.ts");
	await writeFile(consumerFile, consumerContent);

	run(
		npmCommand,
		[
			...npmBaseArgs,
			"install",
			"--no-audit",
			"--no-fund",
			tarballPath,
			`@openui5/types@${rootPackage.devDependencies["@openui5/types"]}`,
			`typescript@${rootPackage.devDependencies.typescript}`,
			`@typescript/native@${rootPackage.devDependencies["@typescript/native"]}`,
		],
		{ cwd: tsDir },
	);

	const installedPkgDir = path.join(tsDir, "node_modules", "ui5-lib-guard-router");
	for (const relPath of [
		"LICENSE",
		"README.md",
		"CHANGELOG.md",
		".ui5/build-manifest.json",
		"index.d.ts",
		"resources/ui5/guard/router/.library",
		"resources/ui5/guard/router/manifest.json",
		"resources/ui5/guard/router/library.js",
		"resources/ui5/guard/router/library-preload.js",
		"resources/ui5/guard/router/Router.js",
		"resources/ui5/guard/router/Router-dbg.js",
		"resources/ui5/guard/router/types.d.ts",
		"resources/ui5/guard/router/types.d.ts.map",
		"resources/ui5/guard/router/Router.d.ts",
		"resources/ui5/guard/router/Router.d.ts.map",
		"resources/ui5/guard/router/NavigationOutcome.d.ts",
		"resources/ui5/guard/router/NavigationOutcome.d.ts.map",
		"resources/ui5/guard/router/library.d.ts",
		"resources/ui5/guard/router/library.d.ts.map",
		"src/Router.ts",
		"src/types.ts",
		"src/NavigationOutcome.ts",
		"src/library.ts",
	]) {
		await stat(path.join(installedPkgDir, relPath));
	}

	const internalModules = [
		"GuardConfig",
		"GuardModules",
		"GuardPipeline",
		"HistoryUndo",
		"PatternTree",
		"RouteMeta",
		"Ui5Internals",
	];
	const forbiddenPaths = [
		"dist",
		"types",
		"ui5.yaml",
		"src/.library",
		"src/manifest.json",
		...internalModules.flatMap((name) => [
			`resources/ui5/guard/router/${name}.d.ts`,
			`resources/ui5/guard/router/${name}.d.ts.map`,
		]),
	];
	for (const forbiddenRelPath of forbiddenPaths) {
		if (await exists(path.join(installedPkgDir, forbiddenRelPath))) {
			throw new Error(`The packed tarball must not ship ${forbiddenRelPath}`);
		}
	}

	const indexDtsPath = path.join(installedPkgDir, "index.d.ts");
	const indexDtsContent = await readFile(indexDtsPath, "utf8");
	const declaredModules = parseAmbientIndexDeclarations(indexDtsPath, indexDtsContent);
	const expectedAmbientModules = [
		["ui5/guard/router/Router", "#types/Router"],
		["ui5/guard/router/types", "#types/types"],
		["ui5/guard/router/NavigationOutcome", "#types/NavigationOutcome"],
		["ui5/guard/router/library", "#types/library"],
	];
	if (declaredModules.size !== expectedAmbientModules.length) {
		throw new Error(
			`Expected exactly ${expectedAmbientModules.length} ambient module declarations in index.d.ts, found ${declaredModules.size}: ${[...declaredModules.keys()].join(", ")}`,
		);
	}
	for (const [moduleName, expectedSpecifier] of expectedAmbientModules) {
		const specifiers = declaredModules.get(moduleName);
		if (!specifiers || specifiers.length === 0 || !specifiers.every((spec) => spec === expectedSpecifier)) {
			throw new Error(
				`Installed index.d.ts module "${moduleName}" must re-export from "${expectedSpecifier}", got ${JSON.stringify(specifiers)}`,
			);
		}
	}

	// Verify installed package.json has native root entry points, #types/* imports, and no workspace scripts or devDependencies.
	/** @type {unknown} */
	const installedPkgJson = JSON.parse(await readFile(path.join(installedPkgDir, "package.json"), "utf8"));
	if (!isPlainObject(installedPkgJson)) {
		throw new Error("Installed package.json is not a JSON object");
	}
	if (installedPkgJson.main !== "resources/ui5/guard/router/library.js") {
		throw new Error(`Unexpected main entry point: ${String(installedPkgJson.main)}`);
	}
	if (installedPkgJson.types !== "index.d.ts") {
		throw new Error(`Unexpected types entry point: ${String(installedPkgJson.types)}`);
	}
	const installedImports = isPlainObject(installedPkgJson.imports) ? installedPkgJson.imports : undefined;
	if (!installedImports || installedImports["#types/*"] !== "./resources/ui5/guard/router/*.d.ts") {
		throw new Error(`Unexpected package.json imports map: ${JSON.stringify(installedPkgJson.imports)}`);
	}
	if ("scripts" in installedPkgJson || "devDependencies" in installedPkgJson) {
		throw new Error("Installed package.json must not include workspace scripts or devDependencies");
	}

	// Verify `./package.json` subpath export works via Node module resolution.
	const consumerRequire = createRequire(path.join(tsDir, "package.json"));
	const resolvedPkgJson = consumerRequire.resolve("ui5-lib-guard-router/package.json");
	if (!sameResolvedPath(resolvedPkgJson, path.join(installedPkgDir, "package.json"))) {
		throw new Error(`Unexpected resolved package.json path: ${resolvedPkgJson}`);
	}

	// Verify the installed root build manifest is byte-for-byte identical to the native UI5 build output.
	const installedManifestBytes = await readFile(path.join(installedPkgDir, ".ui5", "build-manifest.json"));
	if (!installedManifestBytes.equals(nativeManifestBytes)) {
		throw new Error("Installed .ui5/build-manifest.json differs from native ui5 build output");
	}
	/** @type {unknown} */
	const buildManifest = JSON.parse(installedManifestBytes.toString("utf8"));
	const manifestPaths =
		isPlainObject(buildManifest) &&
		isPlainObject(buildManifest.project) &&
		isPlainObject(buildManifest.project.resources) &&
		isPlainObject(buildManifest.project.resources.configuration) &&
		isPlainObject(buildManifest.project.resources.configuration.paths)
			? buildManifest.project.resources.configuration.paths
			: undefined;
	if (!manifestPaths || manifestPaths.src !== "resources" || manifestPaths.test !== "test-resources") {
		throw new Error(
			`Expected native root build manifest paths { src: "resources", test: "test-resources" }, got ${JSON.stringify(manifestPaths)}`,
		);
	}

	// Verify independent repacking of the installed package works outside the monorepo with no lifecycle scripts.
	runAndCaptureCombined(npmCommand, [...npmBaseArgs, "pack", "--dry-run"], { cwd: installedPkgDir });

	// Verify every shipped declaration map (exactly the 4 public modules) and JS source map.
	const mapSummary = verifyInstalledPackageMaps(installedPkgDir);
	if (mapSummary.dtsMapCount !== 4) {
		throw new Error(`Expected exactly 4 public .d.ts.map files, found ${mapSummary.dtsMapCount}`);
	}

	// Verify consumer TypeScript compilation with both TS 6 and TS 7 across Bundler, Node16, and NodeNext (skipLibCheck: false).
	const consumerTsc6 = resolveConsumerTsc6(tsDir);
	const consumerTsc7 = resolveConsumerTsc7(tsDir);
	const tsConfigsToCheck = ["tsconfig.json"];
	for (const mode of [
		{ name: "node16", module: "Node16", moduleResolution: "Node16" },
		{ name: "nodenext", module: "NodeNext", moduleResolution: "NodeNext" },
	]) {
		const modeConfigName = `tsconfig.${mode.name}.json`;
		await writeFile(
			path.join(tsDir, modeConfigName),
			`${JSON.stringify(
				{
					compilerOptions: {
						target: "ES2022",
						module: mode.module,
						moduleResolution: mode.moduleResolution,
						strict: true,
						types: ["@openui5/types", "jquery", "qunit", "ui5-lib-guard-router"],
					},
					include: ["consumer.ts"],
				},
				null,
				2,
			)}\n`,
		);
		tsConfigsToCheck.push(modeConfigName);
	}
	for (const tscBin of [consumerTsc6, consumerTsc7]) {
		for (const configName of tsConfigsToCheck) {
			run(process.execPath, [tscBin, "--noEmit", "-p", configName], { cwd: tsDir });
		}
	}

	// Verify internal modules are not exposed in the consumer type surface (must fail specifically with TS2307).
	await writeFile(
		path.join(tsDir, "internal-import.ts"),
		'import GuardPipeline from "ui5/guard/router/GuardPipeline";\nvoid GuardPipeline;\n',
	);
	await writeFile(
		path.join(tsDir, "tsconfig.internal-check.json"),
		`${JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "ES2022",
					moduleResolution: "Bundler",
					strict: true,
					types: ["@openui5/types", "jquery", "qunit", "ui5-lib-guard-router"],
				},
				include: ["internal-import.ts"],
			},
			null,
			2,
		)}\n`,
	);
	const internalImportResult = spawnSync(
		process.execPath,
		[consumerTsc6, "--noEmit", "-p", "tsconfig.internal-check.json"],
		{ cwd: tsDir, encoding: "utf8", shell: false },
	);
	if (internalImportResult.error) {
		throw internalImportResult.error;
	}
	const internalImportOutput = `${internalImportResult.stdout ?? ""}\n${internalImportResult.stderr ?? ""}`;
	if (
		internalImportResult.status === 0 ||
		!internalImportOutput.includes("TS2307") ||
		!internalImportOutput.includes("ui5/guard/router/GuardPipeline")
	) {
		throw new Error(
			`Expected importing internal module ui5/guard/router/GuardPipeline to fail with TS2307, got status=${String(internalImportResult.status)}\n${internalImportOutput}`,
		);
	}

	// Verify real tsserver Go to Definition lands on exact declarations in installed original sources.
	const tsserverPath = resolveConsumerTsServer(tsDir);
	const installedSrcDir = path.join(installedPkgDir, "src");
	const definitionChecks = [
		{
			label: "Router class",
			...locateSymbol(consumerContent, "void Router;", "Router"),
			expectedFile: path.join(installedSrcDir, "Router.ts"),
			expectedLineIncludes: "export default class Router",
		},
		{
			label: "Router#addRouteGuard",
			...locateSymbol(consumerContent, 'routerInstance.addRouteGuard("home"', "addRouteGuard"),
			expectedFile: path.join(installedSrcDir, "Router.ts"),
			expectedLineIncludes: "addRouteGuard(routeName: string",
		},
		{
			label: "Router#navigationSettled",
			...locateSymbol(consumerContent, "void routerInstance.navigationSettled();", "navigationSettled"),
			expectedFile: path.join(installedSrcDir, "Router.ts"),
			expectedLineIncludes: "navigationSettled(): Promise<NavigationResult>",
		},
		{
			label: "NavigationOutcome value",
			...locateSymbol(consumerContent, "void NavigationOutcome;", "NavigationOutcome"),
			expectedFile: path.join(installedSrcDir, "NavigationOutcome.ts"),
			expectedLineIncludes: "const NavigationOutcome:",
		},
		{
			label: "NavigationOutcome.Committed member",
			...locateSymbol(consumerContent, "status: NavigationOutcome.Committed", "Committed"),
			expectedFile: path.join(installedSrcDir, "NavigationOutcome.ts"),
			expectedLineIncludes: 'readonly Committed: "committed";',
		},
		{
			label: "library module",
			...locateSymbol(consumerContent, "void library;", "library"),
			expectedFile: path.join(installedSrcDir, "library.ts"),
			expectedLineIncludes: "const library = Lib.init",
		},
		{
			label: "GuardRouter interface",
			...locateSymbol(consumerContent, "const router: GuardRouter =", "GuardRouter"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export interface GuardRouter extends MobileRouter",
		},
		{
			label: "GuardRouter#addRouteGuard",
			...locateSymbol(consumerContent, 'router.addRouteGuard("home"', "addRouteGuard"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "addRouteGuard(routeName: string",
		},
		{
			label: "GuardRouter#navigationSettled",
			...locateSymbol(consumerContent, "void router.navigationSettled();", "navigationSettled"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "navigationSettled(): Promise<NavigationResult>",
		},
		{
			label: "GuardContext interface",
			...locateSymbol(consumerContent, "declare const context: GuardContext;", "GuardContext"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export interface GuardContext",
		},
		{
			label: "GuardRedirect interface",
			...locateSymbol(consumerContent, "const redirect: GuardRedirect =", "GuardRedirect"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export interface GuardRedirect",
		},
		{
			label: "NavigationResult interface",
			...locateSymbol(consumerContent, "const settlement: NavigationResult =", "NavigationResult"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export interface NavigationResult",
		},
		{
			label: "GuardFn type",
			...locateSymbol(consumerContent, "const enterGuard: GuardFn =", "GuardFn"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export type GuardFn =",
		},
		{
			label: "RouteGuardConfig interface",
			...locateSymbol(consumerContent, "const config: RouteGuardConfig =", "RouteGuardConfig"),
			expectedFile: path.join(installedSrcDir, "types.ts"),
			expectedLineIncludes: "export interface RouteGuardConfig",
		},
	];

	await verifyTsServerDefinitions({
		consumerDir: tsDir,
		consumerFile,
		tsserverPath,
		checks: definitionChecks,
	});

	// Negative regression check: deliberately break Router.d.ts.map by going one directory too far up
	// and verify both map validation and tsserver Go to Definition detect the failure.
	const routerMapPath = path.join(installedPkgDir, "resources", "ui5", "guard", "router", "Router.d.ts.map");
	/** @type {unknown} */
	const routerMap = JSON.parse(await readFile(routerMapPath, "utf8"));
	if (!isPlainObject(routerMap) || !Array.isArray(routerMap.sources) || typeof routerMap.sources[0] !== "string") {
		throw new Error("Unexpected Router.d.ts.map shape during negative test");
	}
	routerMap.sources = [`../${routerMap.sources[0]}`];
	await writeFile(routerMapPath, `${JSON.stringify(routerMap)}\n`);

	let mapCheckFailed = false;
	try {
		verifyInstalledPackageMaps(installedPkgDir);
	} catch {
		mapCheckFailed = true;
	}
	if (!mapCheckFailed) {
		throw new Error("Negative regression check failed: verifyInstalledPackageMaps did not reject broken map");
	}

	let tsServerCheckFailed = false;
	try {
		await verifyTsServerDefinitions({
			consumerDir: tsDir,
			consumerFile,
			tsserverPath,
			checks: [definitionChecks[0]],
		});
	} catch {
		tsServerCheckFailed = true;
	}
	if (!tsServerCheckFailed) {
		throw new Error("Negative regression check failed: verifyTsServerDefinitions did not reject broken map");
	}
}

/**
 * Run pure JavaScript UI5 CLI checks (tree, regular build, self-contained build, serve)
 * against an isolated tarball install with no TypeScript or transpiler.
 * @param {{ tempDir: string; tarballPath: string; npmCommand: string; npmBaseArgs: string[] }} context
 */
async function verifyJavaScriptUi5Consumer({ tempDir, tarballPath, npmCommand, npmBaseArgs }) {
	const jsDir = path.join(tempDir, "js-consumer");
	await mkdir(path.join(jsDir, "webapp"), { recursive: true });

	await writeFile(
		path.join(jsDir, "package.json"),
		`${JSON.stringify(
			{
				name: "ui5-guard-router-js-consumer",
				version: "1.0.0",
				private: true,
				dependencies: {
					"ui5-lib-guard-router": `file:${tarballPath}`,
				},
			},
			null,
			2,
		)}\n`,
	);
	await writeFile(
		path.join(jsDir, "ui5.yaml"),
		[
			'specVersion: "4.0"',
			"metadata:",
			"  name: js.consumer",
			"type: application",
			"framework:",
			"  name: OpenUI5",
			'  version: "1.144.0"',
			"  libraries:",
			"    - name: sap.m",
			"    - name: sap.ui.core",
			"",
		].join("\n"),
	);
	await writeFile(
		path.join(jsDir, "webapp", "manifest.json"),
		`${JSON.stringify(
			{
				_version: "2.0.0",
				"sap.app": {
					id: "js.consumer",
					type: "application",
					applicationVersion: { version: "1.0.0" },
				},
				"sap.ui5": {
					dependencies: {
						minUI5Version: "1.136.0",
						libs: {
							"sap.ui.core": {},
							"sap.m": {},
							"ui5.guard.router": {},
						},
					},
					routing: {
						config: {
							routerClass: "ui5.guard.router.Router",
							async: true,
						},
						routes: [],
					},
				},
			},
			null,
			2,
		)}\n`,
	);
	await writeFile(
		path.join(jsDir, "webapp", "Component.js"),
		[
			'sap.ui.define(["sap/ui/core/UIComponent", "ui5/guard/router/Router"], function (UIComponent) {',
			'\t"use strict";',
			'\treturn UIComponent.extend("js.consumer.Component", {',
			'\t\tmetadata: { manifest: "json" },',
			"\t});",
			"});",
			"",
		].join("\n"),
	);

	run(npmCommand, [...npmBaseArgs, "install", "--no-audit", "--no-fund"], { cwd: jsDir });

	// 1. Verify UI5 CLI resolves the installed dependency from its native root build manifest.
	const treeOutput = runAndCaptureCombined(process.execPath, [ui5CliBin, "tree", "--verbose"], { cwd: jsDir });
	if (!treeOutput.includes("Configuration for module ui5-lib-guard-router is provided in build manifest")) {
		throw new Error("UI5 CLI did not load ui5-lib-guard-router from its root .ui5/build-manifest.json");
	}
	if (!treeOutput.includes("/resources/ => resources")) {
		throw new Error("UI5 CLI did not map ui5.guard.router /resources/ to resources");
	}

	// 2. Verify regular UI5 build reuses pre-built library artifacts without any transpiler.
	const regularBuildOut = runAndCaptureCombined(
		process.execPath,
		[ui5CliBin, "build", "--clean-dest", "--include-dependency=ui5.guard.router"],
		{ cwd: jsDir },
	);
	if (!regularBuildOut.includes("Skipping build of library project ui5.guard.router")) {
		throw new Error("Regular UI5 build did not reuse pre-built ui5.guard.router build manifest");
	}
	const builtLibDir = path.join(jsDir, "dist", "resources", "ui5", "guard", "router");
	for (const fileName of ["library.js", "library-preload.js", "Router.js", "Router-dbg.js", "manifest.json"]) {
		await stat(path.join(builtLibDir, fileName));
	}
	const preloadContent = await readFile(path.join(builtLibDir, "library-preload.js"), "utf8");
	if (!preloadContent.includes('sap.ui.predefine("ui5/guard/router/Router"')) {
		throw new Error("Built library-preload.js does not contain expected UI5 preload entries");
	}
	if (await exists(path.join(jsDir, "dist", "src"))) {
		throw new Error("Regular UI5 app build must not copy library src/ into dist/src");
	}

	// 3. Verify self-contained UI5 build bundles the library without any transpiler.
	run(
		process.execPath,
		[ui5CliBin, "build", "self-contained", "--all", "--clean-dest", "--dest", "dist-self-contained"],
		{ cwd: jsDir },
	);
	const selfContainedBundle = await readFile(
		path.join(jsDir, "dist-self-contained", "resources", "sap-ui-custom.js"),
		"utf8",
	);
	if (!selfContainedBundle.includes("ui5/guard/router/Router")) {
		throw new Error("Self-contained build bundle does not include ui5/guard/router/Router");
	}
	if (await exists(path.join(jsDir, "dist-self-contained", "src"))) {
		throw new Error("Self-contained UI5 app build must not copy library src/ into dist-self-contained/src");
	}

	// 4. Verify `ui5 serve` serves transpiled JS, preload, debug variants, source maps, and manifest directly.
	const port = await getFreePort();
	const server = spawn(process.execPath, [ui5CliBin, "serve", "--port", String(port)], {
		cwd: jsDir,
		stdio: ["ignore", "pipe", "pipe"],
	});

	let stderr = "";
	let serverClosed = false;
	server.once("close", () => {
		serverClosed = true;
	});
	server.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});

	try {
		await new Promise((resolve, reject) => {
			let stdout = "";
			const timer = setTimeout(() => {
				reject(new Error(`Timed out waiting for ui5 serve on port ${port} (stderr: ${stderr.trim()})`));
			}, 20_000);
			server.stdout.on("data", (chunk) => {
				stdout += String(chunk);
				if (stdout.includes("Server started")) {
					clearTimeout(timer);
					resolve(undefined);
				}
			});
			server.once("error", (error) => {
				clearTimeout(timer);
				reject(new Error(`Failed to spawn ui5 serve: ${error.message}`, { cause: error }));
			});
			server.once("exit", (code) => {
				clearTimeout(timer);
				reject(new Error(`ui5 serve exited early with code ${String(code)} (stderr: ${stderr.trim()})`));
			});
		});

		const baseUrl = `http://127.0.0.1:${port}`;
		for (const check of [
			{ urlPath: "/resources/ui5/guard/router/library.js", mustInclude: "sap.ui.define" },
			{
				urlPath: "/resources/ui5/guard/router/library-preload.js",
				mustInclude: 'sap.ui.predefine("ui5/guard/router/Router"',
			},
			{ urlPath: "/resources/ui5/guard/router/Router.js", mustInclude: "sap.ui.define" },
			{ urlPath: "/resources/ui5/guard/router/Router-dbg.js", mustInclude: "sap.ui.define" },
			{ urlPath: "/resources/ui5/guard/router/Router.js.map", mustInclude: '"sourcesContent"' },
			{ urlPath: "/resources/ui5/guard/router/manifest.json", mustInclude: '"ui5.guard.router"' },
		]) {
			const response = await fetch(`${baseUrl}${check.urlPath}`);
			if (response.status !== 200) {
				throw new Error(`ui5 serve returned HTTP ${response.status} for ${check.urlPath}`);
			}
			const body = await response.text();
			if (!body.includes(check.mustInclude)) {
				throw new Error(`ui5 serve response for ${check.urlPath} did not include ${check.mustInclude}`);
			}
		}
	} finally {
		if (!serverClosed && server.pid !== undefined && server.exitCode === null && server.signalCode === null) {
			const closed = new Promise((resolve) => {
				if (serverClosed || server.exitCode !== null || server.signalCode !== null) {
					resolve(undefined);
					return;
				}
				server.once("close", () => resolve(undefined));
			});
			server.kill();
			const killTimer = setTimeout(() => server.kill("SIGKILL"), 2000);
			await closed;
			clearTimeout(killTimer);
		}
	}
}

/**
 * Verify that the monorepo workspace has no leftover root `.ui5` manifest and continues
 * resolving `ui5.guard.router` to live `src/` sources.
 */
async function verifyWorkspaceServesLiveSources() {
	if (await exists(path.join(libDir, ".ui5"))) {
		throw new Error("packages/lib/.ui5 was left behind after packing; it would hijack workspace live sources");
	}
	const demoTree = runAndCaptureCombined(process.execPath, [ui5CliBin, "tree", "--verbose"], { cwd: demoAppDir });
	if (!demoTree.includes("Could not find any build manifest in module ui5-lib-guard-router")) {
		throw new Error("packages/demo-app did not resolve workspace ui5-lib-guard-router without a build manifest");
	}
	if (!demoTree.includes("Configuration for module ui5-lib-guard-router is provided in YAML file at ui5.yaml")) {
		throw new Error("packages/demo-app did not resolve workspace ui5-lib-guard-router via ui5.yaml");
	}
	if (!demoTree.includes("/resources/ => src")) {
		throw new Error("packages/demo-app did not map workspace ui5.guard.router /resources/ to src");
	}
}

async function main() {
	const tempDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "ui5-guard-pack-")));
	const [npmCommand, npmBaseArgs] = npmArgs();

	try {
		run(npmCommand, [...npmBaseArgs, "run", "build", "--workspace=packages/lib"]);
		const nativeManifestBytes = await readFile(path.join(libDistDir, ".ui5", "build-manifest.json"));

		const tarballName = runAndCapture(
			npmCommand,
			[...npmBaseArgs, "pack", "--silent", "--pack-destination", tempDir],
			{ cwd: libDistDir },
		);
		const tarballPath = path.join(tempDir, tarballName.slice(tarballName.lastIndexOf("\n") + 1));

		await verifyWorkspaceServesLiveSources();
		await verifyTypeScriptConsumer({ tempDir, tarballPath, nativeManifestBytes, npmCommand, npmBaseArgs });
		await verifyJavaScriptUi5Consumer({ tempDir, tarballPath, npmCommand, npmBaseArgs });
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
