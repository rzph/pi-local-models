import type { DiscoveredModelInfo, ProbeResult } from "./types.ts";

export interface FetchJsonOptions {
	timeoutMs?: number;
	headers?: Record<string, string>;
	method?: "GET" | "POST";
	body?: unknown;
}

async function fetchJson(url: string, options: FetchJsonOptions = {}): Promise<{ status: number; data: any } | null> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2_000);
	try {
		const headers: Record<string, string> = { ...(options.headers ?? {}) };
		let bodyStr: string | undefined;
		if (options.body !== undefined) {
			headers["content-type"] = "application/json";
			bodyStr = JSON.stringify(options.body);
		}
		const res = await fetch(url, {
			method: options.method ?? "GET",
			headers,
			body: bodyStr,
			signal: controller.signal,
		});
		const text = await res.text();
		let data: any = null;
		try {
			data = text ? JSON.parse(text) : null;
		} catch {
			data = text;
		}
		return { status: res.status, data };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

const KNOWN_PROBE_SUFFIXES = [
	"/v1/models",
	"/v1/chat/completions",
	"/v1/completions",
	"/v1",
	"/health",
	"/props",
	"/slots",
	"/api/tags",
	"/api/ps",
	"/api/show",
	"/api/version",
];

/**
 * Normalize a server URL (baseUrl or probeUrl such as `http://127.0.0.1:8081/health`
 * or `http://127.0.0.1:8080/v1/models`) to its server root (preserving any custom path prefix).
 */
export function normalizeServerRoot(url: string): string {
	const trimmed = url.trim().replace(/\/+$/, "");
	try {
		const u = new URL(trimmed);
		let pathname = u.pathname.replace(/\/+$/, "");
		const lower = pathname.toLowerCase();
		for (const suffix of KNOWN_PROBE_SUFFIXES) {
			if (lower.endsWith(suffix)) {
				pathname = pathname.slice(0, pathname.length - suffix.length);
				break;
			}
		}
		return `${u.protocol}//${u.host}${pathname}`;
	} catch {
		return trimmed.replace(/\/(v1\/models|v1|health|props|api\/tags|api\/ps)$/i, "");
	}
}

export function toOpenAiBaseUrl(url: string): string {
	return `${normalizeServerRoot(url)}/v1`;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function inferContextWindow(model: any, props: any, health: any, fallback: number): number {
	return (
		positiveInt(model?.context_length) ??
		positiveInt(model?.max_context_length) ??
		positiveInt(model?.max_model_len) ??
		positiveInt(model?.limit?.context) ??
		positiveInt(model?.meta?.n_ctx) ??
		positiveInt(model?.meta?.n_ctx_train) ??
		positiveInt(props?.default_generation_settings?.n_ctx) ??
		positiveInt(props?.n_ctx) ??
		positiveInt(health?.max_context) ??
		fallback
	);
}

function inferMaxTokens(model: any, contextWindow: number, fallback: number): number {
	const raw =
		positiveInt(model?.limit?.output) ??
		positiveInt(model?.meta?.llamaswap?.max_output_tokens) ??
		positiveInt(model?.max_output_tokens);
	if (!raw) return Math.min(fallback, contextWindow);
	// Avoid absurd maxTokens (e.g. 262136 on Strata where limit.output ≈ contextWindow).
	return Math.min(raw, Math.max(fallback, 16_384), contextWindow);
}

function inferVision(model: any, health: any, props: any): boolean {
	const modalities = model?.architecture?.input_modalities;
	if (Array.isArray(modalities) && modalities.includes("image")) return true;
	if (health?.images === true) return true;
	if (props?.modalities?.vision === true) return true;
	return false;
}

function inferReasoning(modelId: string, model: any): boolean {
	if (model?.reasoning === true || model?.capabilities?.reasoning === true) return true;
	if (model?.reasoning === false) return false;
	return /\b(qwen3|qwen4|r1|qwq|o1|o3|o4|thinking|reason|dory|deepseek-r)/i.test(modelId);
}

function detectBackend(
	modelsData: any,
	health: any,
	props: any,
	ollamaTags: any,
): ProbeResult["backend"] {
	if (health?.service === "strata") return "strata";
	if (Array.isArray(ollamaTags?.models)) return "ollama";
	const list = Array.isArray(modelsData?.data) ? modelsData.data : [];
	const firstOwner = typeof list[0]?.owned_by === "string" ? list[0].owned_by.toLowerCase() : "";
	if (firstOwner === "strata") return "strata";
	if (firstOwner === "ollama") return "ollama";
	if (firstOwner === "llamacpp" || props?.default_generation_settings?.n_ctx !== undefined) return "llamacpp";
	if (firstOwner === "vllm") return "vllm";
	if (firstOwner === "sglang") return "sglang";
	if (firstOwner === "organization_owner" || firstOwner.includes("lmstudio")) return "lmstudio";
	if (list.length > 0) return "openai-compatible";
	return "unknown";
}

interface OllamaShowDetails {
	contextWindow?: number;
	vision?: boolean;
	reasoning?: boolean;
}

function parseOllamaParametersNumCtx(parameters: unknown): number | undefined {
	if (typeof parameters !== "string") return undefined;
	const m = parameters.match(/^\s*num_ctx\s+(\d+)/m);
	if (!m) return undefined;
	const n = Number.parseInt(m[1], 10);
	return Number.isFinite(n) && n > 0 ? n : undefined;
}

function parseOllamaShow(data: any): OllamaShowDetails {
	if (!data || typeof data !== "object") return {};

	let contextWindow = parseOllamaParametersNumCtx(data.parameters);
	const modelInfo = data.model_info && typeof data.model_info === "object" ? data.model_info : {};

	if (!contextWindow) {
		for (const [key, val] of Object.entries(modelInfo)) {
			if (key.endsWith(".context_length") || key === "context_length") {
				const n = positiveInt(val);
				if (n) {
					contextWindow = n;
					break;
				}
			}
		}
	}

	const caps = Array.isArray(data.capabilities)
		? data.capabilities.filter((c: unknown): c is string => typeof c === "string").map((c: string) => c.toLowerCase())
		: [];

	let vision = caps.includes("vision") || Boolean(data.projector_info);
	if (!vision) {
		for (const key of Object.keys(modelInfo)) {
			if (key.includes(".vision.")) {
				vision = true;
				break;
			}
		}
	}

	let reasoning: boolean | undefined;
	if (caps.includes("thinking") || caps.includes("reasoning")) reasoning = true;

	return { contextWindow, vision, reasoning };
}

async function fetchOllamaDetails(
	root: string,
	modelIds: string[],
	timeoutMs: number,
	headers: Record<string, string>,
): Promise<{
	psAnswered: boolean;
	loadedSet: Set<string>;
	loadedCtx: Map<string, number>;
	details: Map<string, OllamaShowDetails>;
}> {
	let psAnswered = false;
	const loadedSet = new Set<string>();
	const loadedCtx = new Map<string, number>();
	const details = new Map<string, OllamaShowDetails>();

	// 1. Check /api/ps for models currently resident in VRAM + their active context_length.
	const psRes = await fetchJson(`${root}/api/ps`, { timeoutMs, headers });
	if (psRes && psRes.status >= 200 && psRes.status < 300 && Array.isArray(psRes.data?.models)) {
		psAnswered = true;
		for (const m of psRes.data.models) {
			const id = typeof m?.name === "string" ? m.name : typeof m?.model === "string" ? m.model : "";
			if (!id) continue;
			loadedSet.add(id);
			const ctx = positiveInt(m?.context_length);
			if (ctx) loadedCtx.set(id, ctx);
		}
	}

	// 2. Query /api/show (cap at 12 models, prioritizing loaded ones first) for real num_ctx + vision + thinking.
	const ordered = [
		...modelIds.filter((id) => loadedSet.has(id)),
		...modelIds.filter((id) => !loadedSet.has(id)),
	].slice(0, 12);

	await Promise.all(
		ordered.map(async (id) => {
			const showRes = await fetchJson(`${root}/api/show`, {
				method: "POST",
				body: { name: id },
				headers,
				timeoutMs: Math.max(timeoutMs, 1_500),
			});
			if (showRes && showRes.status >= 200 && showRes.status < 300 && showRes.data) {
				details.set(id, parseOllamaShow(showRes.data));
			}
		}),
	);

	return { psAnswered, loadedSet, loadedCtx, details };
}

/**
 * Simple readiness probe: returns true when `probeUrl` responds with 2xx
 * (and, if JSON has `status`, it's not "loading"/"error").
 */
export async function probeReady(
	probeUrl: string,
	options: { timeoutMs?: number; apiKey?: string } = {},
): Promise<boolean> {
	const headers: Record<string, string> = {};
	if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
	const res = await fetchJson(probeUrl, { timeoutMs: options.timeoutMs ?? 2_000, headers });
	if (!res) return false;
	if (res.status < 200 || res.status >= 300) return false;
	if (res.data && typeof res.data === "object") {
		if (res.data.status === "loading" || res.data.status === "error") return false;
		if (res.data.loaded === false) return false;
	}
	return true;
}

/**
 * Rich HTTP probe against an OpenAI-compatible / llama.cpp / Strata / Ollama server.
 * Fetches `/v1/models`, `/health`, `/props`, and (for Ollama) `/api/tags`, `/api/ps`, `/api/show`
 * to extract backend identity, loaded models, real context windows, and vision/reasoning support.
 */
export async function probeServer(
	url: string,
	options: {
		timeoutMs?: number;
		apiKey?: string;
		defaultContextWindow?: number;
		defaultMaxTokens?: number;
	} = {},
): Promise<ProbeResult> {
	const root = normalizeServerRoot(url);
	const baseUrl = `${root}/v1`;
	const timeoutMs = options.timeoutMs ?? 1_500;
	const defaultCtx = options.defaultContextWindow ?? 32_768;
	const defaultMax = options.defaultMaxTokens ?? 16_384;

	const headers: Record<string, string> = {};
	if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;

	const [modelsRes, healthRes, propsRes, tagsRes] = await Promise.all([
		fetchJson(`${baseUrl}/models`, { timeoutMs, headers }),
		fetchJson(`${root}/health`, { timeoutMs, headers }),
		fetchJson(`${root}/props`, { timeoutMs, headers }),
		fetchJson(`${root}/api/tags`, { timeoutMs, headers }),
	]);

	const modelsData = modelsRes && modelsRes.status >= 200 && modelsRes.status < 300 ? modelsRes.data : null;
	const healthLoading =
		healthRes?.status === 503 ||
		(healthRes?.data &&
			typeof healthRes.data === "object" &&
			(healthRes.data.status === "loading" || healthRes.data.loaded === false));
	const health = healthRes && healthRes.status >= 200 && healthRes.status < 300 ? healthRes.data : null;
	const props = propsRes && propsRes.status >= 200 && propsRes.status < 300 ? propsRes.data : null;
	const ollamaTags =
		tagsRes && tagsRes.status >= 200 && tagsRes.status < 300 && Array.isArray(tagsRes.data?.models)
			? tagsRes.data
			: null;

	if (!modelsData && !health && !props && !ollamaTags) {
		return {
			ok: false,
			baseUrl,
			backend: "unknown",
			models: [],
			error: healthLoading ? `Server at ${root} is still loading (HTTP 503)` : `No HTTP response from ${root}`,
		};
	}

	const backend = detectBackend(modelsData, health, props, ollamaTags);
	const models: DiscoveredModelInfo[] = [];

	if (backend === "ollama") {
		const rawList = Array.isArray(ollamaTags?.models)
			? ollamaTags.models
			: Array.isArray(modelsData?.data)
				? modelsData.data
				: [];
		const ids: string[] = [];
		for (const m of rawList) {
			const id =
				typeof m?.name === "string"
					? m.name
					: typeof m?.id === "string"
						? m.id
						: typeof m?.model === "string"
							? m.model
							: "";
			if (id && !ids.includes(id)) ids.push(id);
		}
		const { psAnswered, loadedSet, loadedCtx, details } = await fetchOllamaDetails(
			root,
			ids,
			timeoutMs,
			headers,
		);
		for (const id of ids) {
			const show = details.get(id);
			const contextWindow = loadedCtx.get(id) ?? show?.contextWindow ?? defaultCtx;
			const vision = show?.vision ?? false;
			const reasoning = show?.reasoning ?? inferReasoning(id, null);
			models.push({
				id,
				name: `${id} (ollama)`,
				contextWindow,
				maxTokens: Math.min(defaultMax, contextWindow),
				reasoning,
				input: vision ? ["text", "image"] : ["text"],
				ownedBy: "ollama",
				loaded: psAnswered ? loadedSet.has(id) : !healthLoading,
			});
		}
	} else if (Array.isArray(modelsData?.data)) {
		for (const m of modelsData.data) {
			const id = typeof m?.id === "string" ? m.id : "";
			if (!id) continue;
			const contextWindow = inferContextWindow(m, props, health, defaultCtx);
			const maxTokens = inferMaxTokens(m, contextWindow, defaultMax);
			const vision = inferVision(m, health, props);
			const statusVal = typeof m?.status?.value === "string" ? m.status.value : undefined;
			const loaded = healthLoading
				? false
				: statusVal
					? statusVal === "loaded"
					: health?.loaded !== false;
			models.push({
				id,
				name: typeof m?.name === "string" && m.name ? m.name : `${id} (${backend})`,
				contextWindow,
				maxTokens,
				reasoning: inferReasoning(id, m),
				input: vision ? ["text", "image"] : ["text"],
				ownedBy: typeof m?.owned_by === "string" ? m.owned_by : undefined,
				loaded,
			});
		}
	} else if (typeof health?.model === "string" && health.model) {
		const contextWindow = inferContextWindow(null, props, health, defaultCtx);
		const vision = inferVision(null, health, props);
		models.push({
			id: health.model,
			name: `${health.model} (${backend})`,
			contextWindow,
			maxTokens: Math.min(defaultMax, contextWindow),
			reasoning: inferReasoning(health.model, null),
			input: vision ? ["text", "image"] : ["text"],
			ownedBy: backend,
			loaded: !healthLoading && health.loaded !== false,
		});
	}

	const activeModel = models.find((m) => m.loaded === true);
	const ok = !healthLoading && (models.length > 0 || (health?.status === "ok" && health?.loaded !== false));
	return {
		ok,
		baseUrl,
		backend,
		models,
		activeModelId: activeModel?.id,
	};
}
