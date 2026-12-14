import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { verifyInstalledPackageMaps, verifyTsServerDefinitions } from "./package-map-checks.mjs";

/**
 * Create a minimal valid installed package fixture (native UI5 build output at npm root) and return its root directory.
 * @returns {string}
 */
function createValidPackageFixture() {
	const root = mkdtempSync(path.join(os.tmpdir(), "pkg-map-checks-"));
	const resDir = path.join(root, "resources", "ui5", "guard", "router");
	mkdirSync(path.join(root, "src"), { recursive: true });
	mkdirSync(resDir, { recursive: true });

	writeFileSync(path.join(root, "src", "Router.ts"), "export default class Router {}\n");
	writeFileSync(path.join(resDir, "Router.d.ts"), 'declare module "ui5/guard/router/Router" {}\n');
	writeFileSync(
		path.join(resDir, "Router.d.ts.map"),
		JSON.stringify({
			version: 3,
			file: "Router.d.ts",
			sourceRoot: "",
			sources: ["../../../../src/Router.ts"],
			names: [],
			mappings: ";AAAA",
		}),
	);
	writeFileSync(
		path.join(resDir, "Router.js"),
		"sap.ui.define([],function(){});\n//# sourceMappingURL=Router.js.map",
	);
	writeFileSync(
		path.join(resDir, "Router.js.map"),
		JSON.stringify({
			version: 3,
			file: "Router.js",
			sources: ["./Router.ts"],
			sourcesContent: ["export default class Router {}\n"],
			names: [],
			mappings: "AAAA",
		}),
	);
	writeFileSync(path.join(resDir, "types.js"), "\n//# sourceMappingURL=types.js.map");
	writeFileSync(
		path.join(resDir, "types.js.map"),
		JSON.stringify({ version: 3, file: "types.js", sources: [], names: [], mappings: "" }),
	);
	return root;
}

await test("verifyInstalledPackageMaps passes for valid portable declaration and JS maps", () => {
	const root = createValidPackageFixture();
	try {
		const summary = verifyInstalledPackageMaps(root);
		assert.deepEqual(summary, { dtsMapCount: 1, jsMapCount: 2 });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a .d.ts.map traverses one directory too far up", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.d.ts.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "",
				sources: ["../../../../../src/Router.ts"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /escapes installed package root/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a .d.ts.map uses Windows backslashes", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.d.ts.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "..\\..\\..\\..",
				sources: ["src\\Router.ts"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /non-portable backslash/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a .js.map lacks sourcesContent and points to a missing file", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.js.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.js",
				sources: ["./Missing.ts"],
				names: [],
				mappings: "AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /target does not exist/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a .js.map embeds sourcesContent but leaks an absolute build path", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.js.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.js",
				sources: ["/home/runner/work/Router.ts"],
				sourcesContent: ["export default class Router {}\n"],
				names: [],
				mappings: "AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /absolute path/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a .d.ts.map sourceRoot is a Windows drive path", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.d.ts.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "C:/repo",
				sources: ["src/Router.ts"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /absolute path/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyInstalledPackageMaps fails when a map source uses a drive-relative path, file:// URI, or directory target", () => {
	const root = createValidPackageFixture();
	try {
		const mapPath = path.join(root, "resources", "ui5", "guard", "router", "Router.d.ts.map");
		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "",
				sources: ["C:Router.ts"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /absolute path/);

		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "",
				sources: ["file:///repo/Router.ts"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /absolute path/);

		writeFileSync(
			mapPath,
			JSON.stringify({
				version: 3,
				file: "Router.d.ts",
				sourceRoot: "",
				sources: ["../../../../src"],
				names: [],
				mappings: ";AAAA",
			}),
		);
		assert.throws(() => verifyInstalledPackageMaps(root), /target is not a file/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

await test("verifyTsServerDefinitions rejects immediately on unexpected child exit and malformed JSON frames", async () => {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), "tsserver-err-"));
	try {
		const consumerFile = path.join(tempDir, "consumer.ts");
		writeFileSync(consumerFile, "export const x = 1;\n");

		const exitScript = path.join(tempDir, "fake-exit.cjs");
		writeFileSync(exitScript, "process.stderr.write('boom'); process.exit(2);\n");
		await assert.rejects(
			() =>
				verifyTsServerDefinitions({
					consumerDir: tempDir,
					consumerFile,
					tsserverPath: exitScript,
					checks: [],
				}),
			/exited unexpectedly/,
		);

		const badJsonScript = path.join(tempDir, "fake-bad-json.cjs");
		writeFileSync(
			badJsonScript,
			"const body = '{not-json'; process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\\r\\n\\r\\n${body}`);\n",
		);
		await assert.rejects(
			() =>
				verifyTsServerDefinitions({
					consumerDir: tempDir,
					consumerFile,
					tsserverPath: badJsonScript,
					checks: [],
				}),
			/malformed JSON frame/,
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});
