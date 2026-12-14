import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildDistPackageJson, buildIndexDts, stageDistPackage } from "./stage-dist-package.mjs";
import { isPlainObject } from "./upstream-parity-manifest-utils.mjs";

await test("buildDistPackageJson points entry points to native dist root, defines #types/* imports, and omits scripts/devDependencies", () => {
	const distPkg = buildDistPackageJson({
		name: "ui5-lib-guard-router",
		version: "1.8.2",
		license: "MIT",
		main: "dist/resources/ui5/guard/router/library.js",
		types: "dist/index.d.ts",
		scripts: { build: "ui5 build", prepack: "echo no" },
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
	const dts = buildIndexDts();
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

await test("stageDistPackage emits public declarations via tsc, omits internal modules, and preserves .ui5/build-manifest.json", () => {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "stage-dist-pkg-"));
	try {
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
		writeFileSync(
			path.join(tempRoot, "src", "types.ts"),
			"export interface PublicOption {\n\tenabled: boolean;\n}\n",
		);
		writeFileSync(
			path.join(tempRoot, "src", "InternalHelper.ts"),
			"export function secretHelper(): number {\n\treturn 42;\n}\n",
		);
		writeFileSync(
			path.join(tempRoot, "src", "Router.ts"),
			[
				'import type { PublicOption } from "ui5/guard/router/types";',
				'import { secretHelper } from "./InternalHelper";',
				"export default class Router {",
				"\tconfigure(option: PublicOption): number {",
				"\t\treturn option.enabled ? secretHelper() : 0;",
				"\t}",
				"}",
				"",
			].join("\n"),
		);
		writeFileSync(path.join(tempRoot, "src", "manifest.json"), "{}\n");
		writeFileSync(path.join(tempRoot, "src", ".library"), "<library/>\n");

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

		stageDistPackage(tempRoot, {
			publicModules: [
				{ name: "Router", hasDefaultExport: true },
				{ name: "types", hasDefaultExport: false },
			],
		});

		// Build manifest is untouched byte-for-byte; no extra types/ directory is created.
		assert.equal(readFileSync(path.join(distDir, ".ui5", "build-manifest.json"), "utf8"), nativeManifest);
		assert.equal(existsSync(path.join(distDir, "types")), false);

		// Only public declarations/maps are shipped; internal helper declarations are omitted.
		assert.equal(existsSync(path.join(resDir, "Router.d.ts")), true);
		assert.equal(existsSync(path.join(resDir, "Router.d.ts.map")), true);
		assert.equal(existsSync(path.join(resDir, "types.d.ts")), true);
		assert.equal(existsSync(path.join(resDir, "types.d.ts.map")), true);
		assert.equal(existsSync(path.join(resDir, "InternalHelper.d.ts")), false);
		assert.equal(existsSync(path.join(resDir, "InternalHelper.d.ts.map")), false);

		// index.d.ts uses #types/* private subpath imports.
		const indexDts = readFileSync(path.join(distDir, "index.d.ts"), "utf8");
		assert.ok(indexDts.includes('declare module "ui5/guard/router/Router"'));
		assert.ok(indexDts.includes('export { default } from "#types/Router";'));
		assert.ok(!indexDts.includes("InternalHelper"));

		// Only .ts sources were staged under dist/src.
		assert.equal(existsSync(path.join(distDir, "src", "Router.ts")), true);
		assert.equal(existsSync(path.join(distDir, "src", "manifest.json")), false);
		assert.equal(existsSync(path.join(distDir, "src", ".library")), false);

		// Declaration map emitted natively by tsc points 4 levels up to dist/src/Router.ts.
		/** @type {unknown} */
		const emittedMap = JSON.parse(readFileSync(path.join(resDir, "Router.d.ts.map"), "utf8"));
		assert.ok(isPlainObject(emittedMap));
		assert.equal(emittedMap.sourceRoot, "");
		assert.deepEqual(emittedMap.sources, ["../../../../src/Router.ts"]);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

await test("stageDistPackage rejects public declarations that contain relative module imports", () => {
	const tempRoot = mkdtempSync(path.join(os.tmpdir(), "stage-dist-pkg-rel-"));
	try {
		const distDir = path.join(tempRoot, "dist");
		mkdirSync(path.join(tempRoot, "src"), { recursive: true });
		mkdirSync(path.join(distDir, ".ui5"), { recursive: true });

		writeFileSync(
			path.join(tempRoot, "package.json"),
			JSON.stringify({ name: "ui5-lib-guard-router", version: "1.8.2", license: "MIT", type: "module" }),
		);
		writeFileSync(path.join(tempRoot, "README.md"), "# readme\n");
		writeFileSync(path.join(tempRoot, "LICENSE"), "MIT\n");
		writeFileSync(path.join(tempRoot, "CHANGELOG.md"), "# changelog\n");
		writeFileSync(path.join(tempRoot, "src", "types.ts"), "export interface Foo { a: string; }\n");
		writeFileSync(
			path.join(tempRoot, "src", "Router.ts"),
			'import type { Foo } from "./types";\nexport default class Router { foo?: Foo; }\n',
		);
		writeFileSync(
			path.join(distDir, ".ui5", "build-manifest.json"),
			JSON.stringify({ project: { resources: { configuration: { paths: { src: "resources" } } } } }),
		);

		assert.throws(
			() =>
				stageDistPackage(tempRoot, {
					publicModules: [
						{ name: "Router", hasDefaultExport: true },
						{ name: "types", hasDefaultExport: false },
					],
				}),
			/relative module import/i,
		);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});
