// Stages `packages/lib/dist` as the publishable npm package root right after `ui5 build --clean-dest --create-build-manifest`.
//
// `dist/.ui5/build-manifest.json` is kept unchanged as emitted by UI5 Tooling
// (`project.resources.configuration.paths: { src: "resources", test: "test-resources" }`).
// This script adds the npm metadata (`package.json` with `#types/*` subpath imports),
// docs (`README.md`, `LICENSE`, `CHANGELOG.md`), original TypeScript sources (`src/**/*.ts`)
// for editor Go to Definition, emits public `.d.ts` and `.d.ts.map` files directly with TypeScript
// (`emitDeclarationOnly` + `declarationMap`), and writes the ambient `dist/index.d.ts` entry point.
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
 * Internal helper modules are omitted from the published declaration surface.
 *
 * @type {ReadonlyArray<{ name: string; hasDefaultExport: boolean }>}
 */
export const PUBLIC_MODULES = [
	{ name: "Router", hasDefaultExport: true },
	{ name: "types", hasDefaultExport: false },
	{ name: "NavigationOutcome", hasDefaultExport: true },
	{ name: "library", hasDefaultExport: true },
];

const PUBLIC_MODULE_NAMES = new Set(PUBLIC_MODULES.map((entry) => entry.name));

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
 * @param {ReadonlyArray<{ name: string; hasDefaultExport: boolean }>} [modules]
 * @returns {string}
 */
export function buildIndexDts(modules = PUBLIC_MODULES) {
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
 * prune internal module declarations so only the public API surface is shipped, and verify
 * emitted declarations contain no relative module imports that would fail under Node16/NodeNext.
 *
 * @param {{ distDir: string; rootFiles: string[]; publicModules?: ReadonlyArray<{ name: string; hasDefaultExport: boolean }> }} input
 */
export function emitPublicDeclarations({ distDir, rootFiles, publicModules = PUBLIC_MODULES }) {
	const distSrcDir = path.join(distDir, "src");
	const distResourcesDir = path.join(distDir, ...LIBRARY_RESOURCE_SEGMENTS);
	mkdirSync(distResourcesDir, { recursive: true });

	// Remove any pre-existing declaration artifacts before emitting fresh tsc output.
	for (const entry of readdirSync(distResourcesDir, { withFileTypes: true })) {
		if (entry.isFile() && (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.ts.map"))) {
			rmSync(path.join(distResourcesDir, entry.name));
		}
	}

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

	const allowedNames =
		publicModules === PUBLIC_MODULES ? PUBLIC_MODULE_NAMES : new Set(publicModules.map((m) => m.name));
	for (const entry of readdirSync(distResourcesDir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		if (!entry.name.endsWith(".d.ts") && !entry.name.endsWith(".d.ts.map")) continue;
		const moduleName = entry.name.replace(/\.d\.ts(\.map)?$/, "");
		if (!allowedNames.has(moduleName)) {
			rmSync(path.join(distResourcesDir, entry.name));
		}
	}

	const relativeImportPattern = /\b(?:import|export)\b[^;]*?\bfrom\s*["']\.{1,2}\//g;
	for (const mod of publicModules) {
		const dtsPath = path.join(distResourcesDir, `${mod.name}.d.ts`);
		const mapPath = path.join(distResourcesDir, `${mod.name}.d.ts.map`);
		if (!existsSync(dtsPath) || !existsSync(mapPath)) {
			throw new Error(`Missing expected emitted declaration or map for public module "${mod.name}"`);
		}
		const dtsText = readFileSync(dtsPath, "utf8");
		const relativeMatches = [...dtsText.matchAll(relativeImportPattern)];
		if (relativeMatches.length > 0) {
			throw new Error(
				`Public declaration ${dtsPath} contains relative module import(s) incompatible with Node16/NodeNext without extensions: ${relativeMatches.map((m) => m[0]).join(", ")}`,
			);
		}
	}
}

/**
 * Stage `dist/` inside `packageRoot` as a self-contained npm package root without touching
 * `dist/.ui5/build-manifest.json`.
 *
 * @param {string} packageRoot
 * @param {{ publicModules?: ReadonlyArray<{ name: string; hasDefaultExport: boolean }> }} [options]
 */
export function stageDistPackage(packageRoot, options = {}) {
	const publicModules = options.publicModules ?? PUBLIC_MODULES;
	const distDir = path.join(packageRoot, "dist");
	const manifestPath = path.join(distDir, ".ui5", "build-manifest.json");
	if (!statSync(manifestPath).isFile()) {
		throw new Error(`Expected native UI5 build manifest at ${manifestPath}`);
	}

	const manifestBefore = readFileSync(manifestPath);

	/** @type {unknown} */
	const sourcePkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
	if (!isPlainObject(sourcePkg)) {
		throw new Error(`Invalid package.json at ${path.join(packageRoot, "package.json")}`);
	}

	const distPkg = buildDistPackageJson(sourcePkg);
	writeFileSync(path.join(distDir, "package.json"), `${JSON.stringify(distPkg, null, "\t")}\n`);

	for (const docFile of PACKAGE_DOCS) {
		copyFileSync(path.join(packageRoot, docFile), path.join(distDir, docFile));
	}

	const copiedSources = copyTypeScriptSources(path.join(packageRoot, "src"), path.join(distDir, "src"));
	if (copiedSources.length === 0) {
		throw new Error(`No .ts files found under ${path.join(packageRoot, "src")}`);
	}

	emitPublicDeclarations({ distDir, rootFiles: copiedSources, publicModules });
	writeFileSync(path.join(distDir, "index.d.ts"), buildIndexDts(publicModules));

	const manifestAfter = readFileSync(manifestPath);
	if (!manifestBefore.equals(manifestAfter)) {
		throw new Error("Native dist/.ui5/build-manifest.json was unexpectedly modified during staging");
	}
}

if (import.meta.main) {
	stageDistPackage(process.cwd());
}
