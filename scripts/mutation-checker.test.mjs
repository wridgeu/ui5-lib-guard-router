import assert from "node:assert/strict";
import { test } from "node:test";
import { createChecker } from "./mutation-checker.mjs";

await test("mutation checking reports invalid replacements without changing the next check", async () => {
	const start = { line: 0, column: 0 };
	const location = { start, end: start };
	const checker = createChecker();
	try {
		await checker.init();
		const results = await checker.check([
			{
				id: "invalid",
				fileName: "packages/lib/src/NavigationOutcome.ts",
				location,
				replacement: "export const probe: number = false;\n",
				mutatorName: "BooleanLiteral",
			},
			{
				id: "valid",
				fileName: "packages/lib/src/Router.ts",
				location,
				replacement: "export const probe: number = 1;\n",
				mutatorName: "NumberLiteral",
			},
		]);
		assert.equal(results.invalid.status, "compileError");
		assert.match(results.invalid.reason, /NavigationOutcome\.ts.*TS2322/);
		assert.equal(results.valid.status, "passed");
	} finally {
		checker.dispose();
	}
});
