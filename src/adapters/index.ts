import type { ExecRunner } from "../exec.ts";
import { defaultExecRunner } from "../exec.ts";
import type { BackendAdapter, ServerConfig } from "../types.ts";
import { CommandAdapter } from "./command.ts";
import { HttpAdapter } from "./http.ts";
import { StrataAdapter } from "./strata.ts";

export function createAdapter(
	config: ServerConfig,
	stateDir: string,
	runner: ExecRunner = defaultExecRunner,
): BackendAdapter {
	switch (config.adapter) {
		case "strata-runtime":
			return new StrataAdapter(config, runner);
		case "command":
			return new CommandAdapter(config, stateDir, runner);
		case "http":
			return new HttpAdapter(config, runner);
	}
}
