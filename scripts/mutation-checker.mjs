import path from "node:path";
import { CheckStatus } from "@stryker-mutator/api/check";
import { declareFactoryPlugin, PluginKind } from "@stryker-mutator/api/plugin";
import { API, formatDiagnostics } from "typescript/sync";

/** @param {import("typescript/sync").Snapshot} snapshot */
function diagnostics(snapshot) {
	const { program } = snapshot.getProjects()[0];
	return [
		...program.getConfigFileParsingDiagnostics(),
		...program.getProgramDiagnostics(),
		...program.getGlobalDiagnostics(),
		...program.getSyntacticDiagnostics(),
		...program.getSemanticDiagnostics(),
	];
}

export function createChecker() {
	const api = new API();
	const snapshot = api.createSnapshot({ openProjects: [path.resolve("packages/lib/tsconfig.json")] });
	const { program } = snapshot.getProjects()[0];
	return {
		async init() {
			const errors = diagnostics(snapshot);
			if (errors.length) throw new Error(formatDiagnostics(errors, api));
		},
		/** @param {import("@stryker-mutator/api/core").Mutant[]} mutants */
		async check(mutants) {
			/** @type {Record<string, import("@stryker-mutator/api/check").CheckResult>} */
			const results = {};
			for (const { id, fileName, location, replacement } of mutants) {
				const { start, end } = location;
				const file = path.resolve(fileName);
				const source = program.getSourceFile(file);
				if (!source) throw new Error(`Mutation outside library project: ${file}`);
				const from = source.getPositionOfLineAndCharacter(start.line, start.column);
				const to = source.getPositionOfLineAndCharacter(end.line, end.column);
				const text = source.text.slice(0, from) + replacement + source.text.slice(to);
				api.runWithTemporaryFileUpdate(snapshot, file, text, (updated) => {
					const errors = diagnostics(updated);
					results[id] = errors.length
						? { status: CheckStatus.CompileError, reason: formatDiagnostics(errors, api) }
						: { status: CheckStatus.Passed };
				});
			}
			return results;
		},
		dispose() {
			snapshot.dispose();
			api.close();
		},
	};
}

export const strykerPlugins = [declareFactoryPlugin(PluginKind.Checker, "typescript", createChecker)];
