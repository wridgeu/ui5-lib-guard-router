import * as ts from "typescript/ast";
import { API } from "typescript/sync";

export const IDENTIFIER = /[A-Za-z_$][\w$]*/g;

/**
 * The names in the code of a TypeScript source, string contents included. Comments and JSDoc
 * are left out: a name that only they mention is not a name the code has.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function sourceNames(source) {
	using api = new API();
	using parsed = api.createSourceFile("source.ts", source);
	const file = parsed.sourceFile;
	/** @type {string[]} */
	const names = [];
	/** @param {ts.Node} node */
	const visit = (node) => {
		if (ts.isJSDoc(node)) return;
		const children = ts.getChildren(node);
		if (children.length === 0) names.push(...(node.getText().match(IDENTIFIER) ?? []));
		for (const child of children) visit(child);
	};
	visit(file);
	return names;
}
