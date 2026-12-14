// Durable source-map, declaration-map, and tsserver Go-to-Definition checks for an installed package.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { isPlainObject } from "./upstream-parity-manifest-utils.mjs";

/**
 * @typedef {{
 *   label: string;
 *   line: number;
 *   offset: number;
 *   expectedFile: string;
 *   expectedLineIncludes: string;
 * }} DefinitionCheck
 */

/**
 * Recursively collect all files matching `suffix` under `dir`.
 * @param {string} dir
 * @param {string} suffix
 * @returns {string[]}
 */
function findFiles(dir, suffix) {
	/** @type {string[]} */
	const results = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			results.push(...findFiles(fullPath, suffix));
		} else if (entry.isFile() && entry.name.endsWith(suffix)) {
			results.push(fullPath);
		}
	}
	return results.toSorted();
}

/**
 * Check whether a path string is absolute on POSIX or Windows (including drive-rooted,
 * drive-relative `C:foo`, and `file:` URI forms).
 * @param {string} rawPath
 * @returns {boolean}
 */
function isAbsoluteSourcePath(rawPath) {
	return (
		path.posix.isAbsolute(rawPath) ||
		path.win32.isAbsolute(rawPath) ||
		/^[A-Za-z]:/.test(rawPath) ||
		/^file:/i.test(rawPath)
	);
}

/**
 * Assert that a raw source path or sourceRoot is portable (POSIX separators, non-absolute).
 * @param {{ rawSourceRoot: string; rawSource: string; mapPath: string }} input
 */
function assertPortableSourcePath({ rawSourceRoot, rawSource, mapPath }) {
	if (rawSourceRoot.includes("\\") || rawSource.includes("\\")) {
		throw new Error(
			`Map ${mapPath} contains non-portable backslash separator: "${rawSourceRoot}" / "${rawSource}"`,
		);
	}
	if (isAbsoluteSourcePath(rawSourceRoot) || isAbsoluteSourcePath(rawSource)) {
		throw new Error(`Map ${mapPath} contains absolute path: "${rawSourceRoot}" / "${rawSource}"`);
	}
}

/**
 * Assert that a relative path stays inside `rootDir` and points to an existing file.
 * @param {{ rootDir: string; baseDir: string; rawSourceRoot: string; rawSource: string; mapPath: string }} input
 */
function assertResolvedInsidePackage({ rootDir, baseDir, rawSourceRoot, rawSource, mapPath }) {
	assertPortableSourcePath({ rawSourceRoot, rawSource, mapPath });

	const joined = rawSourceRoot ? path.posix.join(rawSourceRoot, rawSource) : rawSource;
	const resolved = path.resolve(baseDir, joined);
	const relFromRoot = path.relative(path.resolve(rootDir), resolved);
	if (relFromRoot === ".." || relFromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relFromRoot)) {
		throw new Error(`Map ${mapPath} escapes installed package root: "${joined}" -> ${resolved}`);
	}
	const stats = statSync(resolved, { throwIfNoEntry: false });
	if (!stats) {
		throw new Error(`Map ${mapPath} target does not exist ("${joined}"): ${resolved}`);
	}
	if (!stats.isFile()) {
		throw new Error(`Map ${mapPath} target is not a file: ${resolved}`);
	}
}

/**
 * Validate a single regular source map object (`*.js.map` or `*-dbg.js.map` or an indexed map section).
 * @param {{ packageDir: string; mapPath: string; mapObject: Record<string, unknown>; allowEmptySources: boolean }} input
 */
function validateJsMapObject({ packageDir, mapPath, mapObject, allowEmptySources }) {
	const rawSources = mapObject.sources;
	if (!Array.isArray(rawSources)) {
		throw new Error(`JS source map ${mapPath} has no sources array`);
	}
	if (rawSources.length === 0) {
		if (allowEmptySources) return;
		throw new Error(`JS source map ${mapPath} has an empty sources array`);
	}

	const rawSourceRoot = typeof mapObject.sourceRoot === "string" ? mapObject.sourceRoot : "";

	const rawContent = mapObject.sourcesContent;
	const hasEmbeddedContent =
		Array.isArray(rawContent) &&
		rawContent.length === rawSources.length &&
		rawContent.every((entry) => typeof entry === "string" && entry.length > 0);

	for (const entry of rawSources) {
		if (typeof entry !== "string" || entry.length === 0) {
			throw new Error(`JS source map ${mapPath} contains invalid source entry`);
		}
		assertPortableSourcePath({ rawSourceRoot, rawSource: entry, mapPath });
		if (!hasEmbeddedContent) {
			assertResolvedInsidePackage({
				rootDir: packageDir,
				baseDir: path.dirname(mapPath),
				rawSourceRoot,
				rawSource: entry,
				mapPath,
			});
		}
	}
}

/**
 * Validate every shipped `.d.ts.map` and `.js.map` inside an installed package directory.
 * @param {string} packageDir
 * @returns {{ dtsMapCount: number; jsMapCount: number }}
 */
export function verifyInstalledPackageMaps(packageDir) {
	const resourcesDir = path.join(packageDir, "resources");
	const dtsMaps = findFiles(resourcesDir, ".d.ts.map");
	if (dtsMaps.length === 0) {
		throw new Error(`No .d.ts.map files found under ${resourcesDir}`);
	}

	for (const mapPath of dtsMaps) {
		/** @type {unknown} */
		const parsed = JSON.parse(readFileSync(mapPath, "utf8"));
		if (!isPlainObject(parsed)) {
			throw new Error(`Declaration map ${mapPath} is not a JSON object`);
		}
		if (typeof parsed.mappings !== "string" || parsed.mappings.length === 0) {
			throw new Error(`Declaration map ${mapPath} has empty mappings`);
		}
		if (Array.isArray(parsed.sourcesContent) && parsed.sourcesContent.some((entry) => typeof entry === "string")) {
			throw new Error(
				`Declaration map ${mapPath} embeds sourcesContent, which TypeScript ignores for declaration maps`,
			);
		}
		if (!Array.isArray(parsed.sources) || parsed.sources.length === 0) {
			throw new Error(`Declaration map ${mapPath} has no sources`);
		}

		const rawSourceRoot = typeof parsed.sourceRoot === "string" ? parsed.sourceRoot : "";
		for (const source of parsed.sources) {
			if (typeof source !== "string" || source.length === 0) {
				throw new Error(`Declaration map ${mapPath} contains invalid source entry`);
			}
			assertResolvedInsidePackage({
				rootDir: packageDir,
				baseDir: path.dirname(mapPath),
				rawSourceRoot,
				rawSource: source,
				mapPath,
			});
		}
	}

	const jsMaps = findFiles(resourcesDir, ".js.map");
	if (jsMaps.length === 0) {
		throw new Error(`No .js.map files found under ${resourcesDir}`);
	}

	for (const mapPath of jsMaps) {
		/** @type {unknown} */
		const parsed = JSON.parse(readFileSync(mapPath, "utf8"));
		if (!isPlainObject(parsed)) {
			throw new Error(`JS source map ${mapPath} is not a JSON object`);
		}

		if (Array.isArray(parsed.sections)) {
			let nonEmptySections = 0;
			for (const section of parsed.sections) {
				if (!isPlainObject(section) || !isPlainObject(section.map)) {
					throw new Error(`Indexed JS source map ${mapPath} has malformed section`);
				}
				const sectionSources = section.map.sources;
				if (Array.isArray(sectionSources) && sectionSources.length > 0) {
					nonEmptySections++;
				}
				validateJsMapObject({
					packageDir,
					mapPath,
					mapObject: section.map,
					allowEmptySources: true,
				});
			}
			if (nonEmptySections === 0) {
				throw new Error(`Indexed JS source map ${mapPath} has no mapped sections`);
			}
		} else {
			const jsPath = mapPath.slice(0, -".map".length);
			const jsCode = readFileSync(jsPath, "utf8")
				.replace(/\/\/# sourceMappingURL=.*$/m, "")
				.trim();
			validateJsMapObject({
				packageDir,
				mapPath,
				mapObject: parsed,
				allowEmptySources: jsCode.length === 0,
			});
		}
	}

	return { dtsMapCount: dtsMaps.length, jsMapCount: jsMaps.length };
}

/**
 * Canonicalize a filesystem path via `realpathSync` when it exists, falling back to `path.resolve`.
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalizePath(targetPath) {
	const resolved = path.resolve(targetPath);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/**
 * Compare two filesystem paths respecting symlinks/8.3 paths and platform case sensitivity.
 * @param {string} left
 * @param {string} right
 * @returns {boolean}
 */
export function sameResolvedPath(left, right) {
	const a = canonicalizePath(left);
	const b = canonicalizePath(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Exercise real `tsserver` `definitionAndBoundSpan` on a consumer file and verify that each check
 * resolves to the expected original source file and declaration line inside the installed package.
 *
 * @param {{
 *   consumerDir: string;
 *   consumerFile: string;
 *   tsserverPath: string;
 *   checks: DefinitionCheck[];
 * }} options
 * @returns {Promise<void>}
 */
export async function verifyTsServerDefinitions({ consumerDir, consumerFile, tsserverPath, checks }) {
	const child = spawn(process.execPath, [tsserverPath], {
		cwd: consumerDir,
		stdio: ["pipe", "pipe", "pipe"],
	});

	/** @type {Buffer} */
	let buffer = Buffer.alloc(0);
	let stderr = "";
	let shuttingDown = false;
	let closedFlag = false;
	/** @type {Error | undefined} */
	let fatalError;
	/** @type {Map<number, { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }>} */
	const pending = new Map();
	let seq = 0;

	/** @param {Error} error */
	function failAllPending(error) {
		if (!fatalError) {
			fatalError = error;
		}
		for (const [requestSeq, entry] of pending) {
			pending.delete(requestSeq);
			entry.reject(error);
		}
	}

	child.once("close", () => {
		closedFlag = true;
	});

	child.on("error", (error) => {
		failAllPending(new Error(`Failed to spawn tsserver (${tsserverPath}): ${error.message}`, { cause: error }));
	});

	child.stdin.on("error", (error) => {
		if (!shuttingDown) {
			failAllPending(new Error(`tsserver stdin error: ${error.message}`, { cause: error }));
		}
	});

	child.on("exit", (code, signal) => {
		if (!shuttingDown) {
			failAllPending(
				new Error(
					`tsserver exited unexpectedly (code=${String(code)}, signal=${String(signal)}; stderr: ${stderr.trim()})`,
				),
			);
		}
	});

	child.stderr.on("data", (chunk) => {
		stderr += String(chunk);
	});

	child.stdout.on("data", (chunk) => {
		const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
		buffer = Buffer.concat([buffer, chunkBuf]);
		while (true) {
			const headerEnd = buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) break;
			const header = buffer.subarray(0, headerEnd).toString("utf8");
			const match = /Content-Length:\s*(\d+)/i.exec(header);
			if (!match) {
				buffer = buffer.subarray(headerEnd + 4);
				continue;
			}
			const contentLength = Number(match[1]);
			const bodyStart = headerEnd + 4;
			if (buffer.length < bodyStart + contentLength) break;
			const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString("utf8");
			buffer = buffer.subarray(bodyStart + contentLength);
			/** @type {unknown} */
			let message;
			try {
				message = JSON.parse(bodyText);
			} catch (error) {
				const errMsg = error instanceof Error ? error.message : String(error);
				failAllPending(new Error(`tsserver emitted malformed JSON frame: ${errMsg}`, { cause: error }));
				return;
			}
			if (isPlainObject(message) && message.type === "response" && typeof message.request_seq === "number") {
				const waiter = pending.get(message.request_seq);
				if (waiter) {
					pending.delete(message.request_seq);
					waiter.resolve(message);
				}
			}
		}
	});

	/**
	 * @param {string} command
	 * @param {Record<string, unknown>} args
	 * @returns {Promise<Record<string, unknown>>}
	 */
	function sendRequest(command, args) {
		if (fatalError) {
			return Promise.reject(fatalError);
		}
		seq++;
		const requestSeq = seq;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				pending.delete(requestSeq);
				reject(new Error(`tsserver timed out waiting for "${command}" (stderr: ${stderr.trim()})`));
			}, 20_000);
			pending.set(requestSeq, {
				resolve: (message) => {
					clearTimeout(timer);
					resolve(message);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			child.stdin.write(`${JSON.stringify({ seq: requestSeq, type: "request", command, arguments: args })}\n`);
		});
	}

	try {
		await sendRequest("open", { file: consumerFile });

		for (const check of checks) {
			const response = await sendRequest("definitionAndBoundSpan", {
				file: consumerFile,
				line: check.line,
				offset: check.offset,
			});
			if (
				response.success !== true ||
				!isPlainObject(response.body) ||
				!Array.isArray(response.body.definitions)
			) {
				throw new Error(`tsserver returned no definitions for ${check.label}`);
			}

			const expectedAbs = path.resolve(check.expectedFile);
			const matched = response.body.definitions.some((entry) => {
				if (!isPlainObject(entry) || typeof entry.file !== "string" || !isPlainObject(entry.start)) {
					return false;
				}
				if (typeof entry.start.line !== "number") return false;
				if (!sameResolvedPath(entry.file, expectedAbs)) return false;
				try {
					const targetLines = readFileSync(entry.file, "utf8").split(/\r?\n/);
					const lineText = targetLines[entry.start.line - 1] ?? "";
					return lineText.includes(check.expectedLineIncludes);
				} catch {
					return false;
				}
			});

			if (!matched) {
				const actualSummary = response.body.definitions
					.map((entry) => {
						if (!isPlainObject(entry) || typeof entry.file !== "string" || !isPlainObject(entry.start)) {
							return String(entry);
						}
						const lineNum = typeof entry.start.line === "number" ? entry.start.line : 0;
						let targetLine = "<unreadable>";
						try {
							targetLine = (readFileSync(entry.file, "utf8").split(/\r?\n/)[lineNum - 1] ?? "").trim();
						} catch {
							// Keep fallback label when tsserver points to a missing path.
						}
						return `${path.relative(consumerDir, entry.file).replaceAll("\\", "/")}:${lineNum} -> ${targetLine}`;
					})
					.join("; ");
				throw new Error(
					`Go to Definition failed for ${check.label}: expected ${path.relative(consumerDir, expectedAbs).replaceAll("\\", "/")} containing "${check.expectedLineIncludes}", got [${actualSummary}]`,
				);
			}
		}
	} finally {
		shuttingDown = true;
		if (!closedFlag && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
			const closed = new Promise((resolve) => {
				if (closedFlag || child.exitCode !== null || child.signalCode !== null) {
					resolve(undefined);
					return;
				}
				child.once("close", () => resolve(undefined));
			});
			try {
				child.stdin.write(`${JSON.stringify({ seq: ++seq, type: "request", command: "exit" })}\n`);
				child.stdin.end();
			} catch {
				// Ignore write errors if tsserver already exited.
			}
			const killTimer = setTimeout(() => child.kill("SIGKILL"), 2000);
			await closed;
			clearTimeout(killTimer);
		}
	}
}
