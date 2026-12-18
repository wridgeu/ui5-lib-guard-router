import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	buildDistPackageJson,
	buildIndexDts,
	collectDeclarationModuleSpecifiers,
	stageDistPackage,
} from "./stage-dist-package.mjs";
import { isPlainObject } from "./upstream-parity-manifest-utils.mjs";

/**
 * Scaffold a minimal library workspace fixture with native `dist/.ui5/build-manifest.json`.
 * @param {string} prefix
 * @returns {{ tempRoot: string; distDir: string; resDir: string; nativeManifest: string }}
 */
function createStageFixture(prefix) {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), prefix));
	const distDir = path.join(tempRoot, "dist");
	const resDir = path.join(distDir, "resources", "ui5", "guard", "router");
	mkdirSync(path.join(tempRoot, "src"), { recursive: true });
	mkdirSync(path.join(distDir, ".ui5"), { recursive: true });
	mkdirSync(resDir, { recursive: true });

	writeFileSync(
		path.join(tempRoot, "package.json"),
		JSON.stringify({ name: "ui5-lib-guard-router", version: "1.8.2", license: "MIT", type: "module" }),
	);
	writeFileSync(path.join(tempRoot, "README.md"), "# readme\n");
	writeFileSync(path.join(tempRoot, "LICENSE"), "MIT\n");
	writeFileSync(path.join(tempRoot, "CHANGELOG.md"), "# changelog\n");

	const nativeManifest = JSON.stringify(
		{
			project: {
				type: "library",
				resources: { configuration: { paths: { src: "resources", test: "test-resources" } } },
			},
		},
		null,
		"\t",
	);
	writeFileSync(path.join(distDir, ".ui5", "build-manifest.json"), nativeManifest);
	return { tempRoot, distDir, resDir, nativeManifest };
}

await test("buildDistPackageJson points entry points to native dist root, defines #types/* imports, and omits scripts/devDependencies", () => {
	const distPkg = buildDistPackageJson({
		name: "ui5-lib-guard-router",
		version: "1.8.2",
		license: "MIT",
		main: "dist/resources/ui5/guard/router/library.js",
		types: "dist/index.d.ts",
		scripts: { build: "ui5 build", prepublishOnly: "exit 1" },
		devDependencies: { "@ui5/cli": "^4.0.73" },
		publishConfig: { access: "public" },
		type: "module",
	});

	assert.equal(distPkg.main, "resources/ui5/guard/router/library.js");
	assert.equal(distPkg.types, "index.d.ts");
	assert.deepEqual(distPkg.exports, {
		".": {
			types: "./index.d.ts",
			default: "./resources/ui5/guard/router/library.js",
		},
		"./package.json": "./package.json",
	});
	assert.deepEqual(distPkg.imports, {
		"#types/*": "./resources/ui5/guard/router/*.d.ts",
	});
	assert.equal("scripts" in distPkg, false);
	assert.equal("devDependencies" in distPkg, false);
	assert.deepEqual(distPkg.files, [
		".ui5/build-manifest.json",
		"resources/**/*",
		"index.d.ts",
		"src/**/*",
		"README.md",
		"LICENSE",
		"CHANGELOG.md",
	]);
});

await test("buildIndexDts emits ambient UI5 module declarations backed by #types/*", () => {
	const dts = buildIndexDts([
		{ name: "Router", hasDefaultExport: true },
		{ name: "types", hasDefaultExport: false },
		{ name: "NavigationOutcome", hasDefaultExport: true },
		{ name: "library", hasDefaultExport: true },
	]);
	assert.equal(
		dts,
		[
			'declare module "ui5/guard/router/Router" {',
			'\texport { default } from "#types/Router";',
			'\texport * from "#types/Router";',
			"}",
			'declare module "ui5/guard/router/types" {',
			'\texport * from "#types/types";',
			"}",
			'declare module "ui5/guard/router/NavigationOutcome" {',
			'\texport { default } from "#types/NavigationOutcome";',
			'\texport * from "#types/NavigationOutcome";',
			"}",
			'declare module "ui5/guard/router/library" {',
			'\texport { default } from "#types/library";',
			'\texport * from "#types/library";',
			"}",
			"",
		].join("\n"),
	);
});

await test("collectDeclarationModuleSpecifiers inspects TypeScript AST and ignores comments", () => {
	const source = [
		'/// <reference path="./triple-slash.d.ts" />',
		'/** Example in JSDoc: import foo from "./not-a-real-import"; export * from "../also-comment"; */',
		'// import "./line-comment";',
		'import type { A } from "ui5/guard/router/types";',
		'import "./side-effect";',
		'export { B } from "../relative-reexport";',
		'export type Inline = import("./inline-type-query").Secret;',
		'declare module "ui5/guard/router/InternalAugment" {}',
		'export const docText = "import x from \\"./string-literal\\"";',
		"",
	].join("\n");

	assert.deepEqual(collectDeclarationModuleSpecifiers("sample.d.ts", source), [
		"./triple-slash.d.ts",
		"ui5/guard/router/types",
		"./side-effect",
		"../relative-reexport",
		"./inline-type-query",
		"ui5/guard/router/InternalAugment",
	]);
});

await test("stageDistPackage detects default exports via TypeChecker, prunes nested internal modules, cleans stale dist/src, and preserves build manifest", () => {
	const { tempRoot, distDir, resDir, nativeManifest } = createStageFixture("stage-dist-pkg-");
	try {
		mkdirSync(path.join(tempRoot, "src", "internal"), { recursive: true });
		// Pre-populate a stale dist/src file to confirm it is wiped on re-stage.
		mkdirSync(path.join(distDir, "src"), { recursive: true });
		writeFileSync(path.join(distDir, "src", "Stale.ts"), "export const stale = true;\n");

		writeFileSync(
			path.join(tempRoot, "src", "types.ts"),
			[
				'/** Misleading comment: export default class Fake {} and import x from "./fake"; */',
				"export interface PublicOption {",
				"\tenabled: boolean;",
				"}",
				"",
			].join("\n"),
		);
		writeFileSync(
			path.join(tempRoot, "src", "internal", "Secret.ts"),
			"export function secretHelper(): number {\n\treturn 42;\n}\n",
		);
		writeFileSync(
			path.join(tempRoot, "src", "Router.ts"),
			[
				'import type { PublicOption } from "ui5/guard/router/types";',
				'import { secretHelper } from "./internal/Secret";',
				"export default class Router {",
				"\tconfigure(option: PublicOption): number {",
				"\t\treturn option.enabled ? secretHelper() : 0;",
				"\t}",
				"}",
				"",
			].join("\n"),
		);
		// Aliased default export (`export { value as default }`).
		writeFileSync(
			path.join(tempRoot, "src", "AliasDefault.ts"),
			"const value = 1;\nexport { value as default };\n",
		);
		// Explicit re-export of default (`export { default } from "..."`).
		writeFileSync(
			path.join(tempRoot, "src", "ReexportDefault.ts"),
			'export { default } from "ui5/guard/router/AliasDefault";\n',
		);
		// Star re-export from a module with a default export does NOT forward default.
		writeFileSync(
			path.join(tempRoot, "src", "StarOnly.ts"),
			'export * from "ui5/guard/router/types";\nexport * from "ui5/guard/router/AliasDefault";\n',
		);
		writeFileSync(path.join(tempRoot, "src", "manifest.json"), "{}\n");
		writeFileSync(path.join(tempRoot, "src", ".library"), "<library/>\n");

		stageDistPackage(tempRoot, {
			publicModules: ["Router", "types", "AliasDefault", "ReexportDefault", "StarOnly"],
		});

		// Build manifest is untouched byte-for-byte; no extra types/ directory is created.
		assert.equal(readFileSync(path.join(distDir, ".ui5", "build-manifest.json"), "utf8"), nativeManifest);
		assert.equal(existsSync(path.join(distDir, "types")), false);

		// Only public declarations/maps are shipped; nested internal directory is pruned completely.
		assert.equal(existsSync(path.join(resDir, "Router.d.ts")), true);
		assert.equal(existsSync(path.join(resDir, "Router.d.ts.map")), true);
		assert.equal(existsSync(path.join(resDir, "types.d.ts")), true);
		assert.equal(existsSync(path.join(resDir, "internal")), false);

		// index.d.ts reflects TypeChecker-derived default exports accurately.
		const indexDts = readFileSync(path.join(distDir, "index.d.ts"), "utf8");
		assert.ok(
			indexDts.includes('declare module "ui5/guard/router/Router" {\n\texport { default } from "#types/Router";'),
		);
		assert.ok(indexDts.includes('declare module "ui5/guard/router/types" {\n\texport * from "#types/types";\n}'));
		assert.ok(
			indexDts.includes(
				'declare module "ui5/guard/router/AliasDefault" {\n\texport { default } from "#types/AliasDefault";',
			),
		);
		assert.ok(
			indexDts.includes(
				'declare module "ui5/guard/router/ReexportDefault" {\n\texport { default } from "#types/ReexportDefault";',
			),
		);
		assert.ok(
			indexDts.includes('declare module "ui5/guard/router/StarOnly" {\n\texport * from "#types/StarOnly";\n}'),
		);
		assert.ok(!indexDts.includes("Secret"));

		// Stale dist/src files were cleaned, and non-.ts assets were not copied.
		assert.equal(existsSync(path.join(distDir, "src", "Stale.ts")), false);
		assert.equal(existsSync(path.join(distDir, "src", "Router.ts")), true);
		assert.equal(existsSync(path.join(distDir, "src", "manifest.json")), false);
		assert.equal(existsSync(path.join(distDir, "src", ".library")), false);

		// Declaration map emitted natively by tsc points 4 levels up to dist/src/Router.ts.
		/** @type {unknown} */
		const emittedMap = JSON.parse(readFileSync(path.join(resDir, "Router.d.ts.map"), "utf8"));
		assert.ok(isPlainObject(emittedMap));
		assert.ok(emittedMap.sourceRoot === undefined || emittedMap.sourceRoot === "");
		assert.deepEqual(emittedMap.sources, ["../../../../src/Router.ts"]);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

await test("stageDistPackage reports semantic errors even when declaration emit succeeds", () => {
	const { tempRoot } = createStageFixture("stage-dist-pkg-diagnostics-");
	try {
		writeFileSync(path.join(tempRoot, "src", "Router.ts"), "export const value: number = false;\n");
		assert.throws(() => stageDistPackage(tempRoot, { publicModules: ["Router"] }), /Router\.ts.*TS2322/);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

await test("stageDistPackage rejects public declarations with relative imports or inline import() type queries", () => {
	const { tempRoot } = createStageFixture("stage-dist-pkg-rel-");
	try {
		writeFileSync(path.join(tempRoot, "src", "types.ts"), "export interface Foo { a: string; }\n");
		writeFileSync(
			path.join(tempRoot, "src", "Router.ts"),
			'export default class Router { foo?: import("./types").Foo; }\n',
		);

		assert.throws(
			() => stageDistPackage(tempRoot, { publicModules: ["Router", "types"] }),
			/relative module specifier/i,
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

await test("stageDistPackage rejects public declarations referencing pruned internal UI5 modules", () => {
	const { tempRoot } = createStageFixture("stage-dist-pkg-leak-");
	try {
		writeFileSync(path.join(tempRoot, "src", "InternalSecret.ts"), "export interface Secret { id: string; }\n");
		writeFileSync(
			path.join(tempRoot, "src", "Router.ts"),
			'import type { Secret } from "ui5/guard/router/InternalSecret";\nexport default class Router { secret?: Secret; }\n',
		);

		assert.throws(() => stageDistPackage(tempRoot, { publicModules: ["Router"] }), /pruned internal module/i);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

await test("stageDistPackage throws a clear error when .ui5/build-manifest.json is missing", () => {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "stage-dist-pkg-nomanifest-"));
	try {
		assert.throws(() => stageDistPackage(tempRoot), /Expected native UI5 build manifest/);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
