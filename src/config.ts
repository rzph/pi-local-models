import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
	AutoselectConfig,
	DiscoveryConfig,
	LocalModelsConfig,
	ServerConfig,
} from "./types.ts";

export const DEFAULT_SCAN_PORTS = [8080, 8081, 1234, 11434, 8000, 30000];

export function getAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEnvRecord(value: unknown, fieldName: string): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (!isPlainObject(value)) {
		throw new Error(`${fieldName} must be an object of string values`);
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v !== "string") {
			throw new Error(`${fieldName}.${k} must be a string`);
		}
		out[k] = v;
	}
	return out;
}

function parseIntBound(value: unknown, fieldName: string, min: number, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		throw new Error(`${fieldName} must be an integer >= ${min}`);
	}
	return value;
}

function parseOptionalIntBound(value: unknown, fieldName: string, min: number): number | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		throw new Error(`${fieldName} must be an integer >= ${min}`);
	}
	return value;
}

export function expandPath(input: string, home = homedir()): string {
	let result = input;
	if (result === "~") return home;
	if (result.startsWith("~/") || result.startsWith("~\\")) {
		result = join(home, result.slice(2));
	}
	result = result.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (match, braced, plain) => {
		const key = braced || plain;
		if (key === "HOME") return home;
		return process.env[key] ?? match;
	});
	return result;
}

function expandStringArray(arr: unknown, home: string): string[] | undefined {
	if (!Array.isArray(arr)) return undefined;
	return arr
		.filter((v): v is string => typeof v === "string")
		.map((v) => expandPath(v, home));
}

function normalizeServer(raw: unknown, index: number, home: string, defaultCooldownMs: number): ServerConfig {
	if (!isPlainObject(raw)) {
		throw new Error(`servers[${index}] must be an object`);
	}
	const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : "";
	const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : "";
	const adapter = raw.adapter;

	if (!id) throw new Error(`servers[${index}].id is required`);
	if (!provider) throw new Error(`servers[${index}].provider is required`);
	if (adapter !== "strata-runtime" && adapter !== "command" && adapter !== "http") {
		throw new Error(`servers[${index}].adapter must be "strata-runtime", "command", or "http"`);
	}

	const vramGroup = typeof raw.vramGroup === "string" && raw.vramGroup.trim() ? raw.vramGroup.trim() : undefined;
	const exclusive = typeof raw.exclusive === "boolean" ? raw.exclusive : Boolean(vramGroup);
	const rawApiKey = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";

	const server: ServerConfig = {
		id,
		provider,
		adapter,
		models: Array.isArray(raw.models) ? raw.models.filter((m): m is string => typeof m === "string") : undefined,
		vramGroup,
		exclusive,
		stopOnExit: typeof raw.stopOnExit === "boolean" ? raw.stopOnExit : false,
		stopOnDeselect: typeof raw.stopOnDeselect === "boolean" ? raw.stopOnDeselect : false,
		cooldownMs: parseIntBound(raw.cooldownMs, `servers[${index}].cooldownMs`, 0, defaultCooldownMs),
		baseUrl: typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? raw.baseUrl.trim().replace(/\/+$/, "") : undefined,
		probeUrl: typeof raw.probeUrl === "string" && raw.probeUrl.trim() ? raw.probeUrl.trim() : undefined,
		apiKey: rawApiKey || "local",
		startTimeoutMs: parseIntBound(raw.startTimeoutMs, `servers[${index}].startTimeoutMs`, 1_000, 600_000),
		stopTimeoutMs: parseIntBound(raw.stopTimeoutMs, `servers[${index}].stopTimeoutMs`, 1_000, 60_000),
		probeTimeoutMs: parseIntBound(raw.probeTimeoutMs, `servers[${index}].probeTimeoutMs`, 100, 5_000),
		registerProvider: typeof raw.registerProvider === "boolean" ? raw.registerProvider : false,
		syncContextWindow: typeof raw.syncContextWindow === "boolean" ? raw.syncContextWindow : undefined,
		priority: typeof raw.priority === "number" && Number.isInteger(raw.priority) ? raw.priority : index,
		unloadCommand: expandStringArray(raw.unloadCommand, home),
		unloadCwd: typeof raw.unloadCwd === "string" && raw.unloadCwd.trim() ? expandPath(raw.unloadCwd, home) : undefined,
		unloadEnv: parseEnvRecord(raw.unloadEnv, `servers[${index}].unloadEnv`),
		defaultContextWindow: parseOptionalIntBound(raw.defaultContextWindow, `servers[${index}].defaultContextWindow`, 1),
		defaultMaxTokens: parseOptionalIntBound(raw.defaultMaxTokens, `servers[${index}].defaultMaxTokens`, 1),
	};

	if (adapter === "strata-runtime") {
		server.strataBin = typeof raw.strataBin === "string" && raw.strataBin.trim() ? expandPath(raw.strataBin, home) : undefined;
		server.strataStartWaitSeconds = parseIntBound(
			raw.strataStartWaitSeconds,
			`servers[${index}].strataStartWaitSeconds`,
			1,
			540,
		);
		server.strataStopWaitSeconds = parseIntBound(
			raw.strataStopWaitSeconds,
			`servers[${index}].strataStopWaitSeconds`,
			1,
			45,
		);
		if (isPlainObject(raw.launchFallbacks)) {
			const fb: Record<string, string[]> = {};
			for (const [k, v] of Object.entries(raw.launchFallbacks)) {
				const expanded = expandStringArray(v, home);
				if (expanded && expanded.length > 0) fb[k] = expanded;
			}
			server.launchFallbacks = fb;
		}
	}

	if (adapter === "command") {
		const hasCommands = raw.commands !== undefined;
		const hasStart = raw.start !== undefined;
		if (hasCommands && hasStart) {
			throw new Error(`servers[${index}] with adapter "command" cannot specify both "commands" and "start"`);
		}
		if (isPlainObject(raw.commands)) {
			const start = expandStringArray(raw.commands.start, home);
			if (!start || start.length === 0) {
				throw new Error(`servers[${index}].commands.start must be a non-empty string array`);
			}
			server.commands = {
				start,
				stop: expandStringArray(raw.commands.stop, home),
				status: expandStringArray(raw.commands.status, home),
				cwd: typeof raw.commands.cwd === "string" && raw.commands.cwd.trim() ? expandPath(raw.commands.cwd, home) : undefined,
				env: parseEnvRecord(raw.commands.env, `servers[${index}].commands.env`),
			};
		} else if (isPlainObject(raw.start)) {
			if (typeof raw.start.command !== "string" || !raw.start.command.trim()) {
				throw new Error(`servers[${index}].start.command is required`);
			}
			server.start = {
				command: expandPath(raw.start.command, home),
				args: expandStringArray(raw.start.args, home) ?? [],
				cwd: typeof raw.start.cwd === "string" && raw.start.cwd.trim() ? expandPath(raw.start.cwd, home) : undefined,
				env: parseEnvRecord(raw.start.env, `servers[${index}].start.env`),
			};
		} else {
			throw new Error(`servers[${index}] with adapter "command" requires either "commands" or "start"`);
		}
		if (typeof raw.statusRunningPattern === "string" && raw.statusRunningPattern.length > 0) {
			server.statusRunningPattern = raw.statusRunningPattern;
		}
		if (typeof raw.pidFile === "string" && raw.pidFile.trim()) {
			server.pidFile = expandPath(raw.pidFile, home);
		}
		if (typeof raw.logFile === "string" && raw.logFile.trim()) {
			server.logFile = expandPath(raw.logFile, home);
		}
	}

	if (adapter === "http" && !server.baseUrl && !server.probeUrl) {
		throw new Error(`servers[${index}] with adapter "http" requires "baseUrl" or "probeUrl"`);
	}

	return server;
}

export interface LoadConfigOptions {
	agentDir?: string;
	cwd?: string;
	trustProject?: boolean;
	explicitPath?: string;
	home?: string;
}

export function findProjectConfigPath(cwd?: string): string | undefined {
	if (!cwd) return undefined;
	const projectPath = resolve(cwd, ".pi", "local-models.json");
	return existsSync(projectPath) ? projectPath : undefined;
}

export function resolveConfigPath(options: LoadConfigOptions = {}): string | undefined {
	const home = options.home ?? homedir();
	if (options.explicitPath) {
		const p = expandPath(options.explicitPath, home);
		return existsSync(p) ? p : undefined;
	}
	const envPath = process.env.PI_LOCAL_MODELS_CONFIG?.trim();
	if (envPath) {
		const p = expandPath(envPath, home);
		if (!existsSync(p)) {
			throw new Error(`PI_LOCAL_MODELS_CONFIG points to nonexistent file: ${p}`);
		}
		return p;
	}
	if (options.cwd && options.trustProject) {
		const projectPath = findProjectConfigPath(options.cwd);
		if (projectPath) return projectPath;
	}
	const agentDir = options.agentDir ?? getAgentDir();
	const globalPath = join(agentDir, "local-models.json");
	if (existsSync(globalPath)) return globalPath;
	return undefined;
}

export function parseConfigObject(
	raw: Record<string, unknown>,
	options: { agentDir?: string; home?: string; configPath?: string } = {},
): LocalModelsConfig {
	const home = options.home ?? homedir();
	const agentDir = options.agentDir ?? getAgentDir();
	const defaultStateDir = join(agentDir, "scratch", "pi-local-models");

	const stateDir =
		typeof raw.stateDir === "string" && raw.stateDir.trim()
			? expandPath(raw.stateDir.trim(), home)
			: defaultStateDir;
	const lockFile =
		typeof raw.lockFile === "string" && raw.lockFile.trim()
			? expandPath(raw.lockFile.trim(), home)
			: join(stateDir, "vram.lock");
	const cooldownMs = parseIntBound(raw.cooldownMs, "cooldownMs", 0, 2_000);

	const rawServers = Array.isArray(raw.servers) ? raw.servers : [];
	const servers = rawServers.map((s, idx) => normalizeServer(s, idx, home, cooldownMs));
	const seenIds = new Set<string>();
	for (const s of servers) {
		if (seenIds.has(s.id)) throw new Error(`Duplicate server id "${s.id}"`);
		seenIds.add(s.id);
	}

	if (raw.autoselect !== undefined && !isPlainObject(raw.autoselect)) {
		throw new Error("autoselect must be an object");
	}
	const rawAuto = isPlainObject(raw.autoselect) ? raw.autoselect : {};
	let logFile: string | undefined;
	if (rawAuto.logFile === undefined) {
		logFile = join(stateDir, "autoselect.log");
	} else if (typeof rawAuto.logFile === "string" && rawAuto.logFile.trim().length > 0) {
		logFile = expandPath(rawAuto.logFile.trim(), home);
	} else {
		// Explicitly empty string disables autoselect logging.
		logFile = undefined;
	}

	const autoselect: AutoselectConfig = {
		enabled: typeof rawAuto.enabled === "boolean" ? rawAuto.enabled : true,
		onReasons: Array.isArray(rawAuto.onReasons)
			? rawAuto.onReasons.filter((r): r is string => typeof r === "string")
			: ["startup", "new"],
		preferReadyOverStarting:
			typeof rawAuto.preferReadyOverStarting === "boolean" ? rawAuto.preferReadyOverStarting : true,
		logFile,
	};

	if (raw.discovery !== undefined && !isPlainObject(raw.discovery)) {
		throw new Error("discovery must be an object");
	}
	const rawDisc = isPlainObject(raw.discovery) ? raw.discovery : {};
	const defaultDiscoveryEnabled = servers.length === 0;
	const discovery: DiscoveryConfig = {
		enabled: typeof rawDisc.enabled === "boolean" ? rawDisc.enabled : defaultDiscoveryEnabled,
		ports: Array.isArray(rawDisc.ports)
			? rawDisc.ports.filter((p): p is number => typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536)
			: [...DEFAULT_SCAN_PORTS],
		host: typeof rawDisc.host === "string" && rawDisc.host.trim() ? rawDisc.host.trim() : "127.0.0.1",
		scanLan: typeof rawDisc.scanLan === "boolean" ? rawDisc.scanLan : false,
		scanTailscale: typeof rawDisc.scanTailscale === "boolean" ? rawDisc.scanTailscale : false,
		extraHosts: Array.isArray(rawDisc.extraHosts)
			? rawDisc.extraHosts.filter((h): h is string => typeof h === "string" && h.trim().length > 0).map((h) => h.trim())
			: [],
		timeoutMs: parseIntBound(rawDisc.timeoutMs, "discovery.timeoutMs", 50, 800),
		registerProviders: typeof rawDisc.registerProviders === "boolean" ? rawDisc.registerProviders : true,
		providerPrefix:
			typeof rawDisc.providerPrefix === "string" && rawDisc.providerPrefix.trim()
				? rawDisc.providerPrefix.trim()
				: "local",
	};

	return {
		lockFile,
		stateDir,
		lockTimeoutMs: parseIntBound(raw.lockTimeoutMs, "lockTimeoutMs", 1_000, 660_000),
		lockStaleMs: parseIntBound(raw.lockStaleMs, "lockStaleMs", 5_000, 900_000),
		cooldownMs,
		autoselect,
		discovery,
		syncContextWindow: typeof raw.syncContextWindow === "boolean" ? raw.syncContextWindow : true,
		servers,
		configPath: options.configPath,
	};
}

function readRawConfigFile(path: string): Record<string, unknown> {
	const rawText = readFileSync(path, "utf8");
	const parsed = JSON.parse(rawText);
	if (!isPlainObject(parsed)) {
		throw new Error(`Invalid local-models config in ${path}: root must be a JSON object`);
	}
	return parsed;
}

function mergeRawConfigs(
	base: Record<string, unknown>,
	override: Record<string, unknown>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...base, ...override };
	if (isPlainObject(base.autoselect) && isPlainObject(override.autoselect)) {
		merged.autoselect = { ...base.autoselect, ...override.autoselect };
	}
	if (isPlainObject(base.discovery) && isPlainObject(override.discovery)) {
		merged.discovery = { ...base.discovery, ...override.discovery };
	}
	if (Array.isArray(base.servers) || Array.isArray(override.servers)) {
		const baseList = Array.isArray(base.servers) ? base.servers : [];
		const overrideList = Array.isArray(override.servers) ? override.servers : [];
		const result: unknown[] = [];
		const indexById = new Map<string, number>();

		// Keep all base entries; reject intra-file duplicates cleanly via parseConfigObject.
		const baseSeen = new Set<string>();
		for (const item of baseList) {
			const id = isPlainObject(item) && typeof item.id === "string" ? item.id.trim() : "";
			if (!id || baseSeen.has(id)) {
				result.push(item);
				continue;
			}
			baseSeen.add(id);
			indexById.set(id, result.length);
			result.push(item);
		}

		// Override matching IDs from global, preserving intra-file duplicates / invalid items for validation.
		const overrideSeen = new Set<string>();
		for (const item of overrideList) {
			const id = isPlainObject(item) && typeof item.id === "string" ? item.id.trim() : "";
			if (!id || overrideSeen.has(id)) {
				result.push(item);
				continue;
			}
			overrideSeen.add(id);
			const existingIdx = indexById.get(id);
			if (existingIdx !== undefined) {
				result[existingIdx] = item;
			} else {
				indexById.set(id, result.length);
				result.push(item);
			}
		}
		merged.servers = result;
	}
	return merged;
}

export function loadConfig(options: LoadConfigOptions = {}): LocalModelsConfig {
	const configPath = resolveConfigPath(options);
	if (!configPath) {
		return parseConfigObject({}, { agentDir: options.agentDir, home: options.home });
	}
	let raw = readRawConfigFile(configPath);
	// If a project config opts into `extendsGlobal: true`, merge it on top of ~/.pi/agent/local-models.json.
	if (raw.extendsGlobal === true) {
		const globalPath = join(options.agentDir ?? getAgentDir(), "local-models.json");
		if (globalPath !== configPath && existsSync(globalPath)) {
			raw = mergeRawConfigs(readRawConfigFile(globalPath), raw);
		}
	}
	return parseConfigObject(raw, {
		agentDir: options.agentDir,
		home: options.home,
		configPath,
	});
}
