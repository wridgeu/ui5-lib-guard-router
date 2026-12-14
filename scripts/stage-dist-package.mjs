// Stages `packages/lib/dist` as the publishable npm package root right after `ui5 build --clean-dest --create-build-manifest`.
//
// `dist/.ui5/build-manifest.json` is kept unchanged as emitted by UI5 Tooling
// (`project.resources.configuration.paths: { src: "resources", test: "test-resources" }`).
// This script adds the npm metadata (`package.json` with `#types/*` subpath imports),
// docs (`README.md`, `LICENSE`, `CHANGELOG.md`), original TypeScript sources (`src/**/*.ts`)
// for editor Go to Definition, emits public `.d.ts` and `.d.ts.map` files directly with TypeScript
// (`emitDeclarationOnly` + `declarationMap`), inspects exports with the TypeScript TypeChecker
// and declaration imports with the TypeScript AST, and writes the ambient `dist/index.d.ts` entry point.
// Usage (from packages/lib): node ../../scripts/stage-dist-package.mjs
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import ts from "typescript";
import { isPlainObject } from "./upstream-parity-manifest-utils.mjs";

const METADATA_FIELDS = [
	"name",
	"version",
	"description",
	"keywords",
	"author",
	"license",
	"repository",
	"bugs",
	"homepage",
	"publishConfig",
	"type",
	"engines",
	"dependencies",
	"peerDependencies",
	"peerDependenciesMeta",
	"optionalDependencies",
];

const PACKAGE_DOCS = ["README.md", "LICENSE", "CHANGELOG.md"];

const DIST_FILES = [
	".ui5/build-manifest.json",
	"resources/**/*",
	"index.d.ts",
	"src/**/*",
	"README.md",
	"LICENSE",
	"CHANGELOG.md",
];

const LIBRARY_RESOURCE_SEGMENTS = ["resources", "ui5", "guard", "router"];
const MODULE_PREFIX = "ui5/guard/router";
const PRIVATE_TYPES_PREFIX = "#types";

/**
 * Public library modules exposed via `dist/index.d.ts` and kept as `.d.ts`/`.d.ts.map` files.
 * Default-export detection is derived semantically via TypeScript's TypeChecker rather than hardcoded.
 * Internal helper modules are omitted from the published declaration surface.
 *
 * @type {readonly string[]}
 */
export const PUBLIC_MODULES = ["Router", "types", "NavigationOutcome", "library"];

/**
 * @typedef {{ name: string; hasDefaultExport: boolean }} PublicModuleExportInfo
 */

/**
 * Derive the publishable `dist/package.json` from the workspace `packages/lib/package.json`.
 * Omits workspace `scripts` and `devDependencies` so the published artifact has no lifecycle hooks
 * and introduces no dev-only dependency graph nodes in consumers.
 *
 * @param {Record<string, unknown>} sourcePkg
 * @returns {Record<string, unknown>}
 */
export function buildDistPackageJson(sourcePkg) {
	/** @type {Record<string, unknown>} */
	const staged = {};
	for (const field of METADATA_FIELDS) {
		if (sourcePkg[field] !== undefined) {
			staged[field] = structuredClone(sourcePkg[field]);
		}
	}

	staged.main = `${LIBRARY_RESOURCE_SEGMENTS.join("/")}/library.js`;
	staged.types = "index.d.ts";
	staged.exports = {
		".": {
			types: "./index.d.ts",
			default: `./${LIBRARY_RESOURCE_SEGMENTS.join("/")}/library.js`,
		},
		"./package.json": "./package.json",
	};
	staged.imports = {
		[`${PRIVATE_TYPES_PREFIX}/*`]: `./${LIBRARY_RESOURCE_SEGMENTS.join("/")}/*.d.ts`,
	};
	staged.files = [...DIST_FILES];

	return staged;
}

/**
 * Build the ambient `dist/index.d.ts` entry point that declares the public UI5 modules
 * via private `#types/*` package subpath imports.
 *
 * @param {readonly PublicModuleExportInfo[]} modules
 * @returns {string}
 */
export function buildIndexDts(modules) {
	/** @type {string[]} */
	const lines = [];
	for (const mod of modules) {
		lines.push(`declare module "${MODULE_PREFIX}/${mod.name}" {`);
		if (mod.hasDefaultExport) {
			lines.push(`\texport { default } from "${PRIVATE_TYPES_PREFIX}/${mod.name}";`);
		}
		lines.push(`\texport * from "${PRIVATE_TYPES_PREFIX}/${mod.name}";`);
		lines.push("}");
	}
	return `${lines.join("\n")}\n`;
}

/**
 * Recursively copy all `.ts` files from `sourceDir` into `targetDir`, preserving relative structure.
 * @param {string} sourceDir
 * @param {string} targetDir
 * @returns {string[]} Absolute paths of copied `.ts` files
 */
function copyTypeScriptSources(sourceDir, targetDir) {
	/** @type {string[]} */
	const copied = [];
	for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
		const srcPath = path.join(sourceDir, entry.name);
		const destPath = path.join(targetDir, entry.name);
		if (entry.isDirectory()) {
			copied.push(...copyTypeScriptSources(srcPath, destPath));
		} else if (entry.isFile() && entry.name.endsWith(".ts")) {
			mkdirSync(path.dirname(destPath), { recursive: true });
			copyFileSync(srcPath, destPath);
			copied.push(destPath);
		}
	}
	return copied.toSorted();
}

/**
 * Recursively remove `.d.ts` and `.d.ts.map` files under `dir` whose relative POSIX module name
 * is not in `allowedNames` (or all declaration artifacts when `allowedNames` is `undefined`).
 * Removes subdirectories that become empty after pruning.
 *
 * @param {string} rootDir
 * @param {string} currentDir
 * @param {ReadonlySet<string> | undefined} allowedNames
 */
function pruneDeclarationFiles(rootDir, currentDir, allowedNames) {
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		const fullPath = path.join(currentDir, entry.name);
		if (entry.isDirectory()) {
			pruneDeclarationFiles(rootDir, fullPath, allowedNames);
			if (readdirSync(fullPath).length === 0) {
				rmSync(fullPath, { recursive: true, force: true });
			}
		} else if (entry.isFile() && (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.ts.map"))) {
			const relPosix = path.relative(rootDir, fullPath).split(path.sep).join("/");
			const moduleName = relPosix.replace(/\.d\.ts(\.map)?$/, "");
			if (!allowedNames || !allowedNames.has(moduleName)) {
				rmSync(fullPath);
			}
		}
	}
}

/**
 * Extract all module specifiers referenced by a TypeScript declaration file using the
 * TypeScript AST (ignoring comments, JSDoc, and string literals in non-import positions).
 *
 * @param {string} filePath
 * @param {string} sourceText
 * @returns {string[]}
 */
export function collectDeclarationModuleSpecifiers(filePath, sourceText) {
	const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	/** @type {string[]} */
	const specifiers = [];

	for (const reference of sourceFile.referencedFiles) {
		specifiers.push(reference.fileName);
	}

	/** @param {ts.Node} node */
	function visit(node) {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			specifiers.push(node.moduleSpecifier.text);
		} else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			specifiers.push(node.moduleSpecifier.text);
		} else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
			specifiers.push(node.name.text);
		} else if (
			ts.isImportTypeNode(node) &&
			ts.isLiteralTypeNode(node.argument) &&
			ts.isStringLiteral(node.argument.literal)
		) {
			specifiers.push(node.argument.literal.text);
		} else if (
			ts.isImportEqualsDeclaration(node) &&
			ts.isExternalModuleReference(node.moduleReference) &&
			node.moduleReference.expression &&
			ts.isStringLiteral(node.moduleReference.expression)
		) {
			specifiers.push(node.moduleReference.expression.text);
		} else if (
			ts.isCallExpression(node) &&
			node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments.length > 0 &&
			ts.isStringLiteral(node.arguments[0])
		) {
			specifiers.push(node.arguments[0].text);
		}
		ts.forEachChild(node, visit);
	}

	visit(sourceFile);
	return specifiers;
}

/**
 * Check whether a module specifier is a relative path (`./`, `../`, `.`, `..`).
 * @param {string} specifier
 * @returns {boolean}
 */
function isRelativeSpecifier(specifier) {
	return specifier === "." || specifier === ".." || specifier.startsWith("./") || specifier.startsWith("../");
}

/**
 * Format TypeScript diagnostics into a concise human-readable error message.
 * @param {readonly ts.Diagnostic[]} diagnostics
 * @returns {string}
 */
function formatDiagnostics(diagnostics) {
	return diagnostics
		.map((diagnostic) => {
			const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
			if (!diagnostic.file || diagnostic.start === undefined) {
				return message;
			}
			const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
			return `${diagnostic.file.fileName}(${line + 1},${character + 1}): TS${diagnostic.code}: ${message}`;
		})
		.join("\n");
}

/**
 * Emit `.d.ts` and `.d.ts.map` files directly from staged `dist/src/*.ts` using TypeScript,
 * determine each public module's default-export presence via TypeScript's TypeChecker,
 * prune internal module declarations so only the public API surface is shipped, and verify via
 * the TypeScript AST that no public `.d.ts` contains relative module specifiers or leaks
 * references to pruned internal library modules.
 *
 * @param {{ distDir: string; rootFiles: string[]; publicModules?: readonly string[] }} input
 * @returns {PublicModuleExportInfo[]}
 */
export function emitPublicDeclarations({ distDir, rootFiles, publicModules = PUBLIC_MODULES }) {
	const resolvedDistDir = path.resolve(distDir);
	const distSrcDir = path.join(resolvedDistDir, "src");
	const distResourcesDir = path.join(resolvedDistDir, ...LIBRARY_RESOURCE_SEGMENTS);
	mkdirSync(distResourcesDir, { recursive: true });

	// Remove any pre-existing declaration artifacts recursively before emitting fresh tsc output.
	pruneDeclarationFiles(distResourcesDir, distResourcesDir, undefined);

	const repoNodeModules = path.resolve(import.meta.dirname, "..", "node_modules");
	/** @type {ts.CompilerOptions} */
	const compilerOptions = {
		target: ts.ScriptTarget.ES2023,
		module: ts.ModuleKind.ES2022,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		strict: true,
		strictNullChecks: true,
		strictPropertyInitialization: false,
		skipLibCheck: true,
		esModuleInterop: true,
		allowSyntheticDefaultImports: true,
		forceConsistentCasingInFileNames: true,
		declaration: true,
		declarationMap: true,
		emitDeclarationOnly: true,
		rootDir: distSrcDir,
		outDir: distResourcesDir,
		paths: {
			[`${MODULE_PREFIX}/*`]: [path.join(distSrcDir, "*")],
		},
		types: ["@openui5/types"],
		typeRoots: [path.join(repoNodeModules, "@types"), repoNodeModules],
	};

	const program = ts.createProgram(rootFiles, compilerOptions);
	const emitResult = program.emit();
	const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics];
	if (diagnostics.length > 0 || emitResult.emitSkipped) {
		throw new Error(`TypeScript declaration emit failed:\n${formatDiagnostics(diagnostics)}`);
	}

	const checker = program.getTypeChecker();
	const allowedNames = new Set(publicModules);
	pruneDeclarationFiles(distResourcesDir, distResourcesDir, allowedNames);

	const internalPrefix = `${MODULE_PREFIX}/`;
	/** @type {PublicModuleExportInfo[]} */
	const exportInfos = [];

	for (const moduleName of publicModules) {
		const dtsPath = path.join(distResourcesDir, `${moduleName}.d.ts`);
		const mapPath = path.join(distResourcesDir, `${moduleName}.d.ts.map`);
		if (!existsSync(dtsPath) || !existsSync(mapPath)) {
			throw new Error(`Missing expected emitted declaration or map for public module "${moduleName}"`);
		}

		const srcPath = path.join(distSrcDir, `${moduleName}.ts`);
		const sourceFile = program.getSourceFile(srcPath);
		if (!sourceFile) {
			throw new Error(`Could not locate TypeScript source file in program for public module "${moduleName}"`);
		}
		const moduleSymbol = checker.getSymbolAtLocation(sourceFile);
		const exports = moduleSymbol ? checker.getExportsOfModule(moduleSymbol) : [];
		const hasDefaultExport = exports.some((symbol) => symbol.getName() === "default");
		exportInfos.push({ name: moduleName, hasDefaultExport });

		const dtsText = readFileSync(dtsPath, "utf8");
		const specifiers = collectDeclarationModuleSpecifiers(dtsPath, dtsText);
		const relativeSpecifiers = specifiers.filter(isRelativeSpecifier);
		if (relativeSpecifiers.length > 0) {
			throw new Error(
				`Public declaration ${dtsPath} contains relative module specifier(s) incompatible with Node16/NodeNext without extensions: ${relativeSpecifiers.join(", ")}`,
			);
		}
		const leakedInternalSpecifiers = specifiers.filter(
			(specifier) =>
				specifier.startsWith(internalPrefix) && !allowedNames.has(specifier.slice(internalPrefix.length)),
		);
		if (leakedInternalSpecifiers.length > 0) {
			throw new Error(
				`Public declaration ${dtsPath} references pruned internal module(s): ${leakedInternalSpecifiers.join(", ")}`,
			);
		}
	}

	return exportInfos;
}

/**
 * Stage `dist/` inside `packageRoot` as a self-contained npm package root without touching
 * `dist/.ui5/build-manifest.json`.
 *
 * @param {string} packageRoot
 * @param {{ publicModules?: readonly string[] }} [options]
 */
export function stageDistPackage(packageRoot, options = {}) {
	const resolvedPackageRoot = path.resolve(packageRoot);
	const publicModules = options.publicModules ?? PUBLIC_MODULES;
	const distDir = path.join(resolvedPackageRoot, "dist");
	const manifestPath = path.join(distDir, ".ui5", "build-manifest.json");
	if (!statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`Expected native UI5 build manifest at ${manifestPath}`);
	}

	const manifestBefore = readFileSync(manifestPath);

	/** @type {unknown} */
	const sourcePkg = JSON.parse(readFileSync(path.join(resolvedPackageRoot, "package.json"), "utf8"));
	if (!isPlainObject(sourcePkg)) {
		throw new Error(`Invalid package.json at ${path.join(resolvedPackageRoot, "package.json")}`);
	}

	const distPkg = buildDistPackageJson(sourcePkg);
	writeFileSync(path.join(distDir, "package.json"), `${JSON.stringify(distPkg, null, "\t")}\n`);

	for (const docFile of PACKAGE_DOCS) {
		copyFileSync(path.join(resolvedPackageRoot, docFile), path.join(distDir, docFile));
	}

	const distSrcDir = path.join(distDir, "src");
	rmSync(distSrcDir, { recursive: true, force: true });
	const copiedSources = copyTypeScriptSources(path.join(resolvedPackageRoot, "src"), distSrcDir);
	if (copiedSources.length === 0) {
		throw new Error(`No .ts files found under ${path.join(resolvedPackageRoot, "src")}`);
	}

	const publicExportInfos = emitPublicDeclarations({ distDir, rootFiles: copiedSources, publicModules });
	writeFileSync(path.join(distDir, "index.d.ts"), buildIndexDts(publicExportInfos));

	const manifestAfter = readFileSync(manifestPath);
	if (!manifestBefore.equals(manifestAfter)) {
		throw new Error("Native dist/.ui5/build-manifest.json was unexpectedly modified during staging");
	}
}

if (import.meta.main) {
	stageDistPackage(process.cwd());
}
