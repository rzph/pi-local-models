import { execFile as execFileCb, spawn } from "node:child_process";
import { openSync, closeSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";

const execFileRaw = promisify(execFileCb);

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface ExecRunner {
	exec(
		command: string,
		args: string[],
		options?: { timeoutMs?: number; cwd?: string; env?: Record<string, string>; maxBuffer?: number },
	): Promise<ExecResult>;
}

export const defaultExecRunner: ExecRunner = {
	async exec(command, args, options = {}) {
		const timeoutMs = options.timeoutMs ?? 30_000;
		try {
			const { stdout, stderr } = await execFileRaw(command, args, {
				timeout: timeoutMs,
				cwd: options.cwd,
				env: options.env ? { ...process.env, ...options.env } : process.env,
				maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
				windowsHide: true,
			});
			return { stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 };
		} catch (err: any) {
			const stdout = typeof err?.stdout === "string" ? err.stdout : "";
			let stderr = typeof err?.stderr === "string" ? err.stderr : "";
			if (!stderr.trim()) {
				if (err?.killed && err?.signal) {
					stderr = `Command timed out after ${timeoutMs}ms (${err.signal})`;
				} else if (typeof err?.message === "string" && err.message.trim()) {
					stderr = err.message.trim();
				}
			}
			const exitCode = typeof err?.code === "number" ? err.code : 1;
			return { stdout, stderr, exitCode };
		}
	},
};

export function errorDetail(err: unknown): string {
	const e = err as any;
	return e?.stderr?.trim() || e?.stdout?.trim() || e?.message || String(err);
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: any) {
		// EPERM means the process exists but belongs to another user.
		return err?.code === "EPERM";
	}
}

export function sleep(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Spawn a detached process in its own process group so it can survive parent exit
 * and be cleanly terminated as a whole group (`kill(-pid, ...)` on POSIX, `taskkill /T` on Windows).
 */
export function spawnDetached(
	command: string,
	args: string[],
	options: { cwd?: string; env?: Record<string, string>; logFile?: string } = {},
): { pid: number; exitPromise: Promise<number | null> } {
	let logFd: number | undefined;
	if (options.logFile) {
		mkdirSync(dirname(options.logFile), { recursive: true });
		logFd = openSync(options.logFile, "a");
	}
	try {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ? { ...process.env, ...options.env } : process.env,
			detached: true,
			windowsHide: true,
			stdio: ["ignore", logFd ?? "ignore", logFd ?? "ignore"],
		});
		const pid = child.pid ?? 0;
		const exitPromise = new Promise<number | null>((resolve) => {
			child.once("exit", (code) => resolve(code));
			child.once("error", () => resolve(1));
		});
		child.unref();
		return { pid, exitPromise };
	} finally {
		if (logFd !== undefined) {
			try {
				closeSync(logFd);
			} catch {
				// ignore
			}
		}
	}
}

/**
 * Terminate a process group (POSIX) or process tree (Windows) with graceful stop -> wait -> force kill.
 */
export async function terminateProcessGroup(pid: number, graceMs = 5_000): Promise<boolean> {
	if (!isProcessAlive(pid)) return false;

	if (process.platform === "win32") {
		await defaultExecRunner.exec("taskkill", ["/PID", String(pid), "/T"], { timeoutMs: 5_000 });
		const deadline = Date.now() + graceMs;
		while (Date.now() < deadline) {
			if (!isProcessAlive(pid)) return true;
			await sleep(200);
		}
		if (isProcessAlive(pid)) {
			await defaultExecRunner.exec("taskkill", ["/PID", String(pid), "/T", "/F"], { timeoutMs: 5_000 });
			const killDeadline = Date.now() + 3_000;
			while (Date.now() < killDeadline) {
				if (!isProcessAlive(pid)) return true;
				await sleep(100);
			}
		}
		return !isProcessAlive(pid);
	}

	const sendSignal = (sig: NodeJS.Signals) => {
		try {
			process.kill(-pid, sig);
			return;
		} catch {
			// Fallback to single PID if not a process group leader
		}
		try {
			process.kill(pid, sig);
		} catch {
			// Already dead
		}
	};

	sendSignal("SIGTERM");
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline) {
		if (!isProcessAlive(pid)) return true;
		await sleep(200);
	}

	if (isProcessAlive(pid)) {
		sendSignal("SIGKILL");
		const killDeadline = Date.now() + 3_000;
		while (Date.now() < killDeadline) {
			if (!isProcessAlive(pid)) return true;
			await sleep(100);
		}
	}
	return !isProcessAlive(pid);
}
