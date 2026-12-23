import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { isProcessAlive, sleep } from "./exec.ts";

interface LockPayload {
	pid: number;
	token: string;
	createdAt: number;
	label?: string;
}

export interface LockOptions {
	timeoutMs?: number;
	staleMs?: number;
	pollMs?: number;
	label?: string;
}

function readLockPayload(lockPath: string): LockPayload | null {
	try {
		const raw = readFileSync(lockPath, "utf8").trim();
		if (!raw) return null;
		const parsed = JSON.parse(raw);
		if (typeof parsed?.pid === "number") {
			return {
				pid: parsed.pid,
				token: typeof parsed.token === "string" ? parsed.token : "",
				createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
				label: typeof parsed.label === "string" ? parsed.label : undefined,
			};
		}
	} catch {
		// Corrupt, racing write, or already unlinked
	}
	return null;
}

function isLockStale(lockPath: string, staleMs: number): boolean {
	const payload = readLockPayload(lockPath);
	if (payload) {
		if (!isProcessAlive(payload.pid)) return true;
		if (payload.createdAt > 0 && Date.now() - payload.createdAt > staleMs) return true;
		return false;
	}
	try {
		const st = statSync(lockPath);
		const age = Date.now() - st.mtimeMs;
		// Empty/corrupt lock older than 5s is stale (crashed mid-write).
		return age > Math.min(staleMs, 5_000);
	} catch {
		return false;
	}
}

/**
 * Atomically create `lockPath` containing the full JSON payload:
 *   1. Write payload into a private temp file in the same directory.
 *   2. `linkSync(tmp, lockPath)` atomically publishes the complete file (throws EEXIST if locked).
 *   3. Always remove the temp link.
 * Falls back to `openSync("wx")` + immediate write + cleanup on filesystems without hardlinks (e.g. FAT32).
 */
function atomicCreateLockFile(lockPath: string, payload: LockPayload): void {
	const dir = dirname(lockPath);
	mkdirSync(dir, { recursive: true });
	const serialized = JSON.stringify(payload);
	const tmpPath = `${lockPath}.tmp.${process.pid}.${payload.token}`;

	try {
		writeFileSync(tmpPath, serialized, { mode: 0o600 });
		try {
			linkSync(tmpPath, lockPath);
			return;
		} catch (err: any) {
			if (err?.code === "EEXIST") throw err;
			// Filesystem does not support hardlinks (EPERM/EXDEV/ENOSYS/ENOTSUP): fall back to O_CREAT|O_EXCL.
			if (err?.code !== "EPERM" && err?.code !== "EXDEV" && err?.code !== "ENOSYS" && err?.code !== "ENOTSUP") {
				throw err;
			}
		}
	} finally {
		try {
			unlinkSync(tmpPath);
		} catch {
			// ignore
		}
	}

	const fd = openSync(lockPath, "wx", 0o600);
	try {
		writeSync(fd, serialized);
	} catch (writeErr) {
		try {
			closeSync(fd);
		} catch {
			// ignore
		}
		try {
			unlinkSync(lockPath);
		} catch {
			// ignore
		}
		throw writeErr;
	}
	closeSync(fd);
}

/**
 * Atomically quarantine a stale lock by renaming it to a unique filename before unlinking,
 * preventing two contenders from both unlinking and deleting a newly acquired live lock.
 */
function removeStaleLockAtomically(lockPath: string): "removed" | "gone" | "permission-denied" | "retry" {
	const stalePath = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
	try {
		renameSync(lockPath, stalePath);
	} catch (err: any) {
		if (err?.code === "ENOENT") return "gone";
		if (err?.code === "EACCES" || err?.code === "EPERM") return "permission-denied";
		return "retry";
	}
	try {
		unlinkSync(stalePath);
	} catch {
		// Best-effort cleanup of quarantined stale file
	}
	return "removed";
}

const SHARED_LOCKS_SYMBOL = Symbol.for("pi-local-models.shared-locks");

/**
 * Return a process-scoped FileLock singleton per resolved lockPath so `/reload`
 * and project-config switches never split the in-process serialization queue.
 */
export function getSharedLock(lockPath: string): FileLock {
	const key = resolve(lockPath);
	const g = globalThis as Record<symbol, Map<string, FileLock> | undefined>;
	let map = g[SHARED_LOCKS_SYMBOL];
	if (!map) {
		map = new Map();
		g[SHARED_LOCKS_SYMBOL] = map;
	}
	let lock = map.get(key);
	if (!lock) {
		lock = new FileLock(key);
		map.set(key, lock);
	}
	return lock;
}

/**
 * Cross-process file lock with per-acquisition token verification, atomic stale-lock
 * takeover, and bounded in-process queueing to serialize GPU/VRAM transitions safely
 * across multiple Pi panes or sub-processes.
 */
export class FileLock {
	readonly lockPath: string;
	private inProcessChain: Promise<void> = Promise.resolve();
	private activeInProcess = 0;

	constructor(lockPath: string) {
		this.lockPath = lockPath;
	}

	/** True when this process or another process currently appears to hold the lock. */
	isHeld(): boolean {
		return this.activeInProcess > 0 || existsSync(this.lockPath);
	}

	async withLock<T>(fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
		const timeoutMs = options.timeoutMs ?? 660_000;
		const deadline = Date.now() + timeoutMs;

		// Bound waiting on the in-process queue by the same deadline.
		const prev = this.inProcessChain;
		let myTurn = false;
		let releaseLocal!: () => void;

		const remainingBeforeQueue = Math.max(0, deadline - Date.now());
		const queueOk = await this.waitWithDeadline(prev, remainingBeforeQueue);
		if (!queueOk) {
			throw new Error(`Timed out waiting for in-process VRAM lock ${this.lockPath}`);
		}

		// Chain onto the current tail AFTER waiting (re-checking if another waiter jumped in).
		while (true) {
			const tail = this.inProcessChain;
			let gateResolve!: () => void;
			const nextGate = new Promise<void>((r) => {
				gateResolve = r;
			});
			this.inProcessChain = nextGate;
			releaseLocal = gateResolve;

			const rem = Math.max(0, deadline - Date.now());
			const ok = await this.waitWithDeadline(tail, rem);
			if (!ok) {
				releaseLocal();
				throw new Error(`Timed out waiting for in-process VRAM lock ${this.lockPath}`);
			}
			myTurn = true;
			break;
		}

		this.activeInProcess += 1;
		try {
			const remainingMs = Math.max(1, deadline - Date.now());
			const releaseFile = await this.acquireFileLock({ ...options, timeoutMs: remainingMs });
			try {
				return await fn();
			} finally {
				releaseFile();
			}
		} finally {
			this.activeInProcess -= 1;
			if (myTurn) releaseLocal();
		}
	}

	private waitWithDeadline(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
		if (timeoutMs <= 0) {
			return Promise.race([promise.then(() => true), Promise.resolve(false)]);
		}
		return new Promise<boolean>((resolvePromise) => {
			let settled = false;
			const timer = setTimeout(() => {
				if (!settled) {
					settled = true;
					resolvePromise(false);
				}
			}, timeoutMs);
			promise.then(
				() => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						resolvePromise(true);
					}
				},
				() => {
					if (!settled) {
						settled = true;
						clearTimeout(timer);
						resolvePromise(true);
					}
				},
			);
		});
	}

	private async acquireFileLock(options: LockOptions): Promise<() => void> {
		const timeoutMs = options.timeoutMs ?? 660_000;
		const staleMs = options.staleMs ?? 900_000;
		const pollMs = options.pollMs ?? 250;
		const deadline = Date.now() + timeoutMs;
		const token = randomUUID();

		while (true) {
			const payload: LockPayload = {
				pid: process.pid,
				token,
				createdAt: Date.now(),
				label: options.label,
			};

			try {
				atomicCreateLockFile(this.lockPath, payload);

				let released = false;
				return () => {
					if (released) return;
					released = true;
					try {
						const current = readLockPayload(this.lockPath);
						// Unlink ONLY when we positively verify our exact PID + acquisition token.
						if (current && current.pid === process.pid && current.token === token) {
							unlinkSync(this.lockPath);
						}
					} catch {
						// Already removed
					}
				};
			} catch (err: any) {
				if (err?.code !== "EEXIST") throw err;

				if (isLockStale(this.lockPath, staleMs)) {
					const outcome = removeStaleLockAtomically(this.lockPath);
					if (outcome === "permission-denied") {
						throw new Error(`Permission denied removing stale VRAM lock ${this.lockPath}`);
					}
					if (outcome === "removed" || outcome === "gone") {
						if (Date.now() < deadline) continue;
					}
				}

				if (Date.now() >= deadline) {
					const holder = readLockPayload(this.lockPath);
					const holderDesc = holder
						? `pid ${holder.pid}${holder.label ? ` (${holder.label})` : ""}`
						: "unknown holder";
					throw new Error(`Timed out waiting for VRAM lock ${this.lockPath} (held by ${holderDesc})`);
				}
				await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
			}
		}
	}
}
