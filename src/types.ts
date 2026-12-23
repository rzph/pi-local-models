/**
 * Core types for pi-local-models.
 * Uses structural Pi interfaces so the package stays zero-dependency and works
 * across @earendil-works/pi-coding-agent versions.
 */

export type AdapterKind = "strata-runtime" | "command" | "http";

export type RuntimeState = "ready" | "starting" | "stopped" | "unknown";

export interface ModelRef {
	provider?: string;
	id?: string;
}

export interface ModelLike {
	provider?: string;
	id?: string;
	name?: string;
	contextWindow?: number;
	maxTokens?: number;
	reasoning?: boolean;
	input?: ("text" | "image")[];
}

export interface DiscoveredModelInfo {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	input: ("text" | "image")[];
	ownedBy?: string;
	loaded?: boolean;
}

export interface ProbeResult {
	ok: boolean;
	baseUrl: string;
	backend: "strata" | "llamacpp" | "ollama" | "lmstudio" | "vllm" | "sglang" | "openai-compatible" | "unknown";
	models: DiscoveredModelInfo[];
	activeModelId?: string;
	error?: string;
}

export interface LiveServerUnit {
	serverId: string;
	provider: string;
	/** Model ID in Pi (for Strata this is the profile name; for single-model servers, modelId or discovered id). */
	modelId?: string;
	state: RuntimeState;
	endpoint?: string;
	contextWindow?: number;
	detail?: string;
}

export interface CommandSpec {
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
}

export interface LifecycleCommands {
	start: string[];
	stop?: string[];
	status?: string[];
	cwd?: string;
	env?: Record<string, string>;
}

export interface ServerConfig {
	/** Unique identifier for this server entry. */
	id: string;
	/** Pi provider name in models.json (or registered dynamically). */
	provider: string;
	/** Backend adapter type. */
	adapter: AdapterKind;
	/** Optional explicit Pi model IDs handled by this server. Omit to match any model under `provider`. */
	models?: string[];
	/** Shared VRAM group name. Servers in the same group with exclusive=true cannot run together. */
	vramGroup?: string;
	/** If true, starting this server stops other running/starting servers in the same vramGroup. Default: true when vramGroup is set. */
	exclusive?: boolean;
	/** Stop this server on session_shutdown if THIS pi process started it. Default: false. */
	stopOnExit?: boolean;
	/** Stop this server immediately when the user switches to another model in model_select. Default: false (lazy stop on before_agent_start). */
	stopOnDeselect?: boolean;
	/** Cooldown in milliseconds after stopping a conflicting server before starting the next one. Default: 2000. */
	cooldownMs?: number;
	/** HTTP endpoint base URL (e.g. http://127.0.0.1:8080/v1 or http://127.0.0.1:8080). */
	baseUrl?: string;
	/** Explicit health/readiness probe URL (e.g. http://127.0.0.1:8081/health or /v1/models). */
	probeUrl?: string;
	/** API key for dynamic provider registration / probing. Default: "local". */
	apiKey?: string;
	/** Timeout in ms to wait for server startup/readiness. Default: 600000 (10 min). */
	startTimeoutMs?: number;
	/** Timeout in ms for stop commands. Default: 60000. */
	stopTimeoutMs?: number;
	/** Timeout in ms for quick status/probe checks. Default: 5000. */
	probeTimeoutMs?: number;
	/** Dynamically register this provider in Pi with discovered models. Default: false (preserves models.json). */
	registerProvider?: boolean;
	/** Sync live contextWindow from server before agent turns. Default: true. */
	syncContextWindow?: boolean;
	/** Priority for autoselect (lower = preferred). Default: array order. */
	priority?: number;
	/**
	 * Optional command to unload the model from VRAM without killing an externally
	 * managed daemon (e.g. `["ollama", "stop", "qwen3"]` or `["lms", "unload", "--all"]`).
	 * Works on both `http` and `command` adapters.
	 */
	unloadCommand?: string[];
	/** Working directory for `unloadCommand`. */
	unloadCwd?: string;
	/** Extra env vars for `unloadCommand`. */
	unloadEnv?: Record<string, string>;

	// --- Adapter: strata-runtime ---
	/** Path to strata binary. Default: process.env.STRATA_BIN || "strata". */
	strataBin?: string;
	/** Wait seconds passed to `strata runtime start --wait`. Default: 540. */
	strataStartWaitSeconds?: number;
	/** Wait seconds passed to `strata runtime stop --wait`. Default: 45. */
	strataStopWaitSeconds?: number;
	/** Optional fallback args passed to `strata` if a profile doesn't exist yet in `strata profile list`. */
	launchFallbacks?: Record<string, string[]>;

	// --- Adapter: command ---
	/** Script-style commands: { start: [...], stop: [...], status?: [...] }. */
	commands?: LifecycleCommands;
	/** Managed foreground daemon mode: spawns detached process group and stops via SIGTERM/SIGKILL on -pid. */
	start?: CommandSpec;
	/** Substring or regex matched against status stdout to treat exit-0 status as running. */
	statusRunningPattern?: string;
	/** PID file path used for managed foreground processes. Defaults to <stateDir>/<id>.pid. */
	pidFile?: string;
	/** Log file path for managed foreground processes. Defaults to <stateDir>/<id>.log. */
	logFile?: string;
	/** Default model metadata when registerProvider=true and server exposes no metadata. */
	defaultContextWindow?: number;
	defaultMaxTokens?: number;
}

export interface AutoselectConfig {
	/** Automatically switch to an already-loaded local model on new sessions. Default: true. */
	enabled: boolean;
	/** SessionStart reasons that trigger autoselect. Default: ["startup", "new"]. */
	onReasons: string[];
	/** Prefer ready/running models over starting models. Default: true. */
	preferReadyOverStarting: boolean;
	/** Optional log file path for autoselect switches. */
	logFile?: string;
}

export interface DiscoveryConfig {
	/** Scan local ports for running unmanaged OpenAI-compatible servers (llama.cpp, Strata, LM Studio, Ollama, vLLM, SGLang). Default: true when no servers are configured, false otherwise. */
	enabled: boolean;
	/** Ports to scan on each host. Default: [8080, 8081, 1234, 11434, 8000, 30000]. */
	ports: number[];
	/** Primary host to scan. Default: "127.0.0.1". */
	host: string;
	/** Also scan reachable LAN neighbors from the system ARP table. Default: false. */
	scanLan: boolean;
	/** Also scan online Tailscale peers via `tailscale status --json`. Default: false. */
	scanTailscale: boolean;
	/** Optional explicit additional hosts (LAN IPs or hostnames) to scan. */
	extraHosts: string[];
	/** Timeout per port probe in ms. Default: 800. */
	timeoutMs: number;
	/** Dynamically register discovered unmanaged servers as Pi providers. Default: true. */
	registerProviders: boolean;
	/** Prefix for dynamically registered provider names. Default: "local". */
	providerPrefix: string;
}

export interface LocalModelsConfig {
	/** Lock file path used to serialize VRAM transitions across multiple Pi processes. */
	lockFile: string;
	/** State directory for managed PID files and logs. */
	stateDir: string;
	/** Lock acquisition timeout in ms. Default: 660000 (11 min). */
	lockTimeoutMs: number;
	/** Consider a lock stale after this many ms if PID check is inconclusive. Default: 900000 (15 min). */
	lockStaleMs: number;
	/** Global default cooldown between stop and start in ms. Default: 2000. */
	cooldownMs: number;
	/** Auto-select configuration. */
	autoselect: AutoselectConfig;
	/** Zero-config / port-scan discovery configuration. */
	discovery: DiscoveryConfig;
	/** Sync live contextWindow from local servers before agent turns. Default: true. */
	syncContextWindow: boolean;
	/** Configured managed or unmanaged servers. */
	servers: ServerConfig[];
	/** Path from which config was loaded, or undefined if running zero-config defaults. */
	configPath?: string;
}

// --- Structural Pi Extension API types (zero runtime dependency on pi packages) ---

export type NotifyLevel = "info" | "warning" | "error";

export interface PiUI {
	notify?: (message: string, level?: NotifyLevel) => void;
	setStatus?: (key: string, text: string | undefined) => void;
}

export interface PiModelRegistry {
	find?: (provider: string, modelId: string) => ModelLike | undefined;
	getAvailable?: () => ModelLike[];
	getAll?: () => ModelLike[];
}

export interface PiSessionManager {
	getEntries?: () => Array<{ type?: string; [k: string]: unknown }>;
}

export interface PiScopedModel {
	model: ModelLike;
}

export interface PiContext {
	model?: ModelRef;
	scopedModels?: readonly PiScopedModel[];
	modelRegistry?: PiModelRegistry;
	sessionManager?: PiSessionManager;
	ui?: PiUI;
	cwd?: string;
	hasUI?: boolean;
	mode?: string;
	isProjectTrusted?: () => boolean;
}

export interface PiProviderModelConfig {
	type?: "chat";
	id: string;
	name: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	compat?: {
		supportsDeveloperRole?: boolean;
		supportsReasoningEffort?: boolean;
	};
}

export interface PiProviderConfig {
	name?: string;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	models?: PiProviderModelConfig[];
}

export interface PiAutocompleteItem {
	value: string;
	label: string;
	description?: string;
}

export interface PiExtensionAPI {
	on: (event: string, handler: (...args: any[]) => any) => (() => void) | void;
	setModel?: (model: ModelLike) => Promise<boolean>;
	registerProvider?: (name: string, config: PiProviderConfig) => void;
	unregisterProvider?: (name: string) => void;
	registerCommand?: (
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: (prefix: string) => PiAutocompleteItem[] | null | Promise<PiAutocompleteItem[] | null>;
			handler: (args: string, ctx: PiContext) => Promise<void> | void;
		},
	) => void;
}

export interface NotifySink {
	notify: (message: string, level?: NotifyLevel) => void;
	setStatus: (text: string | undefined) => void;
}

export interface BackendAdapter {
	readonly config: ServerConfig;
	/** Inspect live state of all units/models managed by this server. */
	inspect(): Promise<LiveServerUnit[]>;
	/** Check if the specific model (or server in general) is currently ready or starting. */
	getState(modelId?: string): Promise<RuntimeState>;
	/** Ensure the specific model (or server) is running and ready. Returns true if THIS call actually started it. */
	start(modelId: string | undefined, sink: NotifySink, shouldContinue?: () => boolean): Promise<{ startedByUs: boolean }>;
	/** Stop one specific model unit or all running units of this server. */
	stop(modelId: string | undefined, sink: NotifySink): Promise<boolean>;
	/**
	 * Release VRAM for this server when another exclusive server in the same vramGroup
	 * needs the GPU. Uses `unloadCommand` when configured so externally managed daemons
	 * stay alive; otherwise falls back to `stop()`.
	 */
	releaseVram?(modelId: string | undefined, sink: NotifySink): Promise<boolean>;
	/** Stop all units of this server EXCEPT the specified modelId (for multi-model backends like Strata). */
	stopOthers(exceptModelId: string | undefined, sink: NotifySink): Promise<boolean>;
}
