import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createChecker } from "./mutation-checker.mjs";

await test("mutation checking reports invalid replacements without changing the next check", async () => {
	const fileName = "packages/lib/src/NavigationOutcome.ts";
	const lines = readFileSync(fileName, "utf8").split("\n");
	const line = lines.findIndex((text) => text.trim().startsWith("Committed:"));
	const value = '"committed"';
	const column = lines[line].indexOf(value);
	const location = { start: { line, column }, end: { line, column: column + value.length } };
	const checker = createChecker();
	try {
		await checker.init();
		const results = await checker.check(
			["false", value].map((replacement, index) => ({
				id: String(index),
				fileName,
				location,
				replacement,
				mutatorName: "StringLiteral",
			})),
		);
		assert.equal(results[0].status, "compileError");
		assert.equal(results[1].status, "passed");
	} finally {
		checker.dispose();
	}
});
