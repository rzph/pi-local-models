import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { defaultExecRunner, type ExecRunner } from "./exec.ts";
import { normalizeServerRoot, probeServer } from "./probe.ts";
import type {
	DiscoveryConfig,
	PiExtensionAPI,
	PiProviderConfig,
	PiProviderModelConfig,
	ProbeResult,
	ServerConfig,
} from "./types.ts";

export interface ScanTarget {
	host: string;
	label?: string;
	source: "localhost" | "lan" | "tailscale" | "extra";
	/** Optional explicit port override (e.g. from extraHosts "192.168.1.50:9000"). */
	portOverride?: number;
	/** Lower rank wins during multi-address deduplication (localhost < lan < extra < tailscale). */
	rank: number;
}

export interface DiscoveredEndpoint {
	host: string;
	hostLabel?: string;
	source: ScanTarget["source"];
	port: number;
	providerName: string;
	probe: ProbeResult;
}

export function buildProviderModels(probe: ProbeResult): PiProviderModelConfig[] {
	return probe.models.map((m) => ({
		type: "chat",
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		input: m.input,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		compat: {
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
		},
	}));
}

function sanitizeSlug(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

function isLoopbackHost(host: string): boolean {
	return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export function formatHostForUrl(host: string): string {
	const cleaned = host.trim();
	if (cleaned.includes(":") && !cleaned.startsWith("[")) {
		return `[${cleaned}]`;
	}
	return cleaned;
}

function parseExtraHost(raw: string): { host: string; portOverride?: number } | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`http://${formatHostForUrl(trimmed)}`);
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const portOverride = url.port ? Number.parseInt(url.port, 10) : undefined;
		return {
			host,
			portOverride: portOverride && portOverride > 0 && portOverride < 65536 ? portOverride : undefined,
		};
	} catch {
		return { host: trimmed };
	}
}

function getOwnLocalIpv4s(): Set<string> {
	const ips = new Set<string>(["127.0.0.1", "0.0.0.0", "::1", "localhost"]);
	const ifaces = networkInterfaces();
	for (const entries of Object.values(ifaces)) {
		for (const entry of entries ?? []) {
			if ((entry.family === "IPv4" || entry.family === "IPv6") && entry.address) {
				ips.add(entry.address);
			}
		}
	}
	return ips;
}

function isUsableNeighborIpv4(ip: string): boolean {
	if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
	const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
	if (parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return false;
	if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) return false;
	if (parts[0] === 169 && parts[1] === 254) return false;
	if (parts[3] === 255) return false;
	return true;
}

/**
 * Parse Linux `/proc/net/arp` contents into reachable neighbor IPv4 addresses.
 */
export function parseLinuxArpTable(content: string): string[] {
	const ips: string[] = [];
	const lines = content.split("\n").slice(1);
	for (const line of lines) {
		const cols = line.trim().split(/\s+/);
		if (cols.length < 4) continue;
		const [ip, _hwType, flags, mac] = cols;
		if (flags === "0x0" || mac === "00:00:00:00:00:00") continue;
		if (isUsableNeighborIpv4(ip)) ips.push(ip);
	}
	return ips;
}

/**
 * Parse `arp -a` output (macOS/BSD/Windows fallback) into neighbor IPv4 addresses.
 */
export function parseArpCommandOutput(output: string): string[] {
	const ips = new Set<string>();
	for (const line of output.split("\n")) {
		if (/incomplete/i.test(line)) continue;
		const matches = line.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/g);
		if (!matches) continue;
		for (const ip of matches) {
			if (isUsableNeighborIpv4(ip)) ips.add(ip);
		}
	}
	return Array.from(ips);
}

/**
 * Discover reachable LAN neighbor IPs via `/proc/net/arp` (Linux) or `arp -a`.
 */
export async function discoverLanHosts(runner: ExecRunner = defaultExecRunner): Promise<ScanTarget[]> {
	const ownIps = getOwnLocalIpv4s();
	let ips: string[] = [];

	if (process.platform === "linux") {
		try {
			const content = readFileSync("/proc/net/arp", "utf8");
			ips = parseLinuxArpTable(content);
		} catch {
			// Fall back to `arp -a`
		}
	}

	if (ips.length === 0) {
		const res = await runner.exec("arp", ["-a"], { timeoutMs: 2_000 });
		if (res.exitCode === 0) {
			ips = parseArpCommandOutput(res.stdout);
		}
	}

	const unique = Array.from(new Set(ips)).filter((ip) => !ownIps.has(ip)).slice(0, 64);
	return unique.map((ip) => ({ host: ip, source: "lan", rank: 1 }));
}

/**
 * Parse `tailscale status --json` output into online peer scan targets.
 */
export function parseTailscaleStatusJson(jsonText: string): ScanTarget[] {
	let parsed: any;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		return [];
	}
	const peers = parsed?.Peer;
	if (!peers || typeof peers !== "object") return [];

	const targets: ScanTarget[] = [];
	for (const peer of Object.values(peers) as any[]) {
		if (!peer || peer.Online !== true) continue;
		const ips: unknown[] = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs : [];
		const ipv4 = ips.find((ip): ip is string => typeof ip === "string" && /^\d+\.\d+\.\d+\.\d+$/.test(ip));
		if (!ipv4) continue;
		const dnsName = typeof peer.DNSName === "string" ? peer.DNSName.replace(/\.$/, "").split(".")[0] : undefined;
		const hostName = typeof peer.HostName === "string" ? peer.HostName : undefined;
		const label = sanitizeSlug(dnsName || hostName || ipv4);
		targets.push({ host: ipv4, label, source: "tailscale", rank: 3 });
	}
	return targets;
}

/**
 * Discover online Tailscale peers via `tailscale status --json` (if installed).
 */
export async function discoverTailscaleHosts(runner: ExecRunner = defaultExecRunner): Promise<ScanTarget[]> {
	const res = await runner.exec("tailscale", ["status", "--json"], { timeoutMs: 2_500 });
	if (res.exitCode !== 0 || !res.stdout.trim()) return [];
	const ownIps = getOwnLocalIpv4s();
	return parseTailscaleStatusJson(res.stdout).filter((t) => !ownIps.has(t.host));
}

function makeProviderName(
	prefix: string,
	target: ScanTarget,
	backend: ProbeResult["backend"],
	port: number,
	used: Set<string>,
): string {
	const backendSlug = backend === "unknown" || backend === "openai-compatible" ? `${port}` : backend;
	const hostPart = target.source === "localhost" ? "" : `-${sanitizeSlug(target.label || target.host)}`;
	const base = `${prefix}${hostPart}-${backendSlug}`;
	if (!used.has(base)) {
		used.add(base);
		return base;
	}
	const withPort = `${base}-${port}`;
	if (!used.has(withPort)) {
		used.add(withPort);
		return withPort;
	}
	let suffix = 2;
	while (used.has(`${withPort}-${suffix}`)) {
		suffix += 1;
	}
	const unique = `${withPort}-${suffix}`;
	used.add(unique);
	return unique;
}

/**
 * Deduplicate endpoints that represent the SAME machine reached over multiple
 * addresses (e.g. localhost + own LAN IP from extraHosts, or LAN + Tailscale
 * with the same machine label/IP), without ever dropping distinct remote servers
 * that merely run the same model on default ports.
 */
export function deduplicateEndpoints(
	candidates: Array<{ target: ScanTarget; port: number; probe: ProbeResult }>,
	ownIps: Set<string> = getOwnLocalIpv4s(),
): Array<{ target: ScanTarget; port: number; probe: ProbeResult }> {
	const sorted = [...candidates].sort((a, b) => a.target.rank - b.target.rank || a.port - b.port);
	const byAddress = new Set<string>();
	const byLocalPort = new Set<number>();
	const byLabelFingerprint = new Set<string>();
	const result: Array<{ target: ScanTarget; port: number; probe: ProbeResult }> = [];

	for (const item of sorted) {
		const addrKey = `${item.target.host}:${item.port}`;
		if (byAddress.has(addrKey)) continue;
		byAddress.add(addrKey);

		const isOwnHost = item.target.source === "localhost" || ownIps.has(item.target.host);
		if (isOwnHost) {
			if (byLocalPort.has(item.port)) continue;
			byLocalPort.add(item.port);
		}

		const modelSig = item.probe.models
			.map((m) => `${m.id}@${m.contextWindow}`)
			.sort()
			.join(",");
		if (item.target.label) {
			const labelKey = `${item.target.label}|${item.probe.backend}|${item.port}|${modelSig}`;
			if (byLabelFingerprint.has(labelKey)) continue;
			byLabelFingerprint.add(labelKey);
		}

		result.push(item);
	}
	return result;
}

function buildCoveredEndpointKeys(configuredServers: ServerConfig[], ownIps: Set<string>): Set<string> {
	const covered = new Set<string>();
	const addUrl = (rawUrl: string) => {
		try {
			const u = new URL(normalizeServerRoot(rawUrl));
			const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
			const port = u.port || (u.protocol === "https:" ? "443" : "80");
			covered.add(`${host}:${port}`);
			// Normalize all loopback aliases symmetrically (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`).
			if (isLoopbackHost(host) || ownIps.has(host)) {
				covered.add(`__loopback__:${port}`);
			}
		} catch {
			// ignore malformed URL
		}
	};

	for (const s of configuredServers) {
		if (s.baseUrl) addUrl(s.baseUrl);
		if (s.probeUrl) addUrl(s.probeUrl);
	}
	return covered;
}

export interface ScanOptions {
	scanLan?: boolean;
	scanTailscale?: boolean;
	runner?: ExecRunner;
}

/**
 * Scan localhost (and optionally LAN via ARP, Tailscale peers, and extraHosts) for
 * running local LLM servers, deduplicating multi-homed addresses and skipping endpoints
 * already covered by explicitly configured servers.
 */
export async function scanLocalEndpoints(
	discovery: DiscoveryConfig,
	configuredServers: ServerConfig[],
	options: ScanOptions = {},
): Promise<DiscoveredEndpoint[]> {
	const ownIps = getOwnLocalIpv4s();
	const coveredKeys = buildCoveredEndpointKeys(configuredServers, ownIps);

	const runner = options.runner ?? defaultExecRunner;
	const doLan = options.scanLan ?? discovery.scanLan;
	const doTailscale = options.scanTailscale ?? discovery.scanTailscale;

	const targets: ScanTarget[] = [{ host: discovery.host, source: "localhost", rank: 0 }];
	for (const rawHost of discovery.extraHosts ?? []) {
		const parsed = parseExtraHost(rawHost);
		if (parsed) {
			targets.push({
				host: parsed.host,
				portOverride: parsed.portOverride,
				source: "extra",
				rank: 2,
			});
		}
	}

	const [lanTargets, tsTargets] = await Promise.all([
		doLan ? discoverLanHosts(runner) : Promise.resolve([]),
		doTailscale ? discoverTailscaleHosts(runner) : Promise.resolve([]),
	]);
	targets.push(...lanTargets, ...tsTargets);

	// Deduplicate target hosts before probing (keep lowest rank per host+portOverride).
	const uniqueTargetsMap = new Map<string, ScanTarget>();
	for (const t of targets) {
		const key = `${t.host}:${t.portOverride ?? "*"}`;
		const prev = uniqueTargetsMap.get(key);
		if (!prev || t.rank < prev.rank) {
			uniqueTargetsMap.set(key, t);
		}
	}
	const uniqueTargets = Array.from(uniqueTargetsMap.values());
	const uniquePorts = Array.from(new Set(discovery.ports));

	// Bound concurrency across host x port probes so large LAN ARP tables don't spike sockets.
	const pairs: Array<{ target: ScanTarget; port: number }> = [];
	for (const target of uniqueTargets) {
		const portsForTarget = target.portOverride ? [target.portOverride] : uniquePorts;
		for (const port of portsForTarget) {
			const hostLower = target.host.toLowerCase();
			if (coveredKeys.has(`${hostLower}:${port}`)) continue;
			if ((isLoopbackHost(hostLower) || ownIps.has(hostLower)) && coveredKeys.has(`__loopback__:${port}`)) {
				continue;
			}
			pairs.push({ target, port });
		}
	}

	const rawFound: Array<{ target: ScanTarget; port: number; probe: ProbeResult }> = [];
	const BATCH_SIZE = 24;
	for (let i = 0; i < pairs.length; i += BATCH_SIZE) {
		const batch = pairs.slice(i, i + BATCH_SIZE);
		const results = await Promise.all(
			batch.map(async ({ target, port }) => {
				const root = `http://${formatHostForUrl(target.host)}:${port}`;
				const probe = await probeServer(root, { timeoutMs: discovery.timeoutMs });
				if (!probe.ok || probe.models.length === 0) return null;
				return { target, port, probe };
			}),
		);
		for (const r of results) {
			if (r) rawFound.push(r);
		}
	}

	const deduped = deduplicateEndpoints(rawFound, ownIps);
	const usedNames = new Set(configuredServers.map((s) => s.provider));
	const found: DiscoveredEndpoint[] = [];
	for (const item of deduped) {
		const providerName = makeProviderName(
			discovery.providerPrefix,
			item.target,
			item.probe.backend,
			item.port,
			usedNames,
		);
		found.push({
			host: item.target.host,
			hostLabel: item.target.label,
			source: item.target.source,
			port: item.port,
			providerName,
			probe: item.probe,
		});
	}
	return found;
}

/**
 * Register discovered unmanaged endpoints as dynamic Pi providers so Pi can use
 * them immediately with their live context windows.
 */
export function registerDiscoveredProviders(
	pi: PiExtensionAPI,
	endpoints: DiscoveredEndpoint[],
	previouslyRegistered: Set<string>,
): void {
	if (!pi.registerProvider) return;
	const activeNow = new Set<string>();

	for (const ep of endpoints) {
		const models = buildProviderModels(ep.probe);
		if (models.length === 0) continue;
		const hostTag = ep.source === "localhost" ? `:${ep.port}` : `${ep.hostLabel || ep.host}:${ep.port}`;
		const providerConfig: PiProviderConfig = {
			name: `${ep.probe.backend} (${hostTag})`,
			baseUrl: ep.probe.baseUrl,
			apiKey: "local",
			api: "openai-completions",
			models,
		};
		try {
			pi.registerProvider(ep.providerName, providerConfig);
			activeNow.add(ep.providerName);
			previouslyRegistered.add(ep.providerName);
		} catch {
			// Skip one bad provider without blocking remaining discovered endpoints
		}
	}

	// Unregister any previously discovered providers that went offline.
	if (pi.unregisterProvider) {
		for (const prev of Array.from(previouslyRegistered)) {
			if (!activeNow.has(prev)) {
				try {
					pi.unregisterProvider(prev);
				} catch {
					// ignore
				}
				previouslyRegistered.delete(prev);
			}
		}
	}
}
