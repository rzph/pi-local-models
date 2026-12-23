# pi-local-models

Local LLM lifecycle manager, VRAM guard, live context-window tracker, and auto-detector for the [Pi](https://pi.dev) coding agent.

- **On-demand start & VRAM exclusivity**: starts the right local server on your first prompt, stops (or unloads via `unloadCommand`) conflicting servers in the same GPU group with cross-process locking + cooldown, and optionally stops servers it launched on exit.
- **Auto-detect, LAN/Tailscale discovery & live context sync**: discovers running servers on `localhost` (and opt-in LAN ARP / Tailscale peers with multi-address deduplication), reads real context windows and vision/thinking support (including Ollama `/api/show` + `/api/ps`), refreshes changed context windows before each turn, and auto-selects the model loaded in VRAM on `startup` / `/new`.
- **Zero runtime dependencies**: pure TypeScript on Node.js 22.19+.

---

## How to use

### 1. Install

```bash
pi install https://github.com/rzph/pi-local-models
```

*(Try once without installing: `pi -e /path/to/pi-local-models`)*

### 2. Start using it

Pick whichever case matches your setup:

- **A local server is already running (zero-config)**
  Just launch `pi`. With no config file, `pi-local-models` probes `127.0.0.1` ports (`8080, 8081, 1234, 11434, 8000, 30000`), detects Strata / `llama.cpp` / LM Studio / Ollama / vLLM / SGLang, reads the real context window, and selects the loaded model automatically.

- **Your models are installed on disk, but stopped — AI-assisted setup (recommended)**
  Inside `pi`, run:
  ```text
  /skill:setup-local-models
  ```
  Pi inspects your existing `~/.pi/agent/models.json` and GPU VRAM, asks where your local models/scripts live, and writes `~/.pi/agent/local-models.json`. Then run `/reload` and `/local-models status`.

  *Using another coding agent (Claude Code, Codex, etc.)?* Tell it:
  > Install `pi-local-models` and follow `skills/setup-local-models/SKILL.md` + `schemas/local-models.schema.json` to configure `~/.pi/agent/local-models.json`.

- **Manual setup**
  Run `/local-models init` inside `pi` (or copy an example from [`examples/`](./examples/) to `~/.pi/agent/local-models.json`), edit your paths, then `/reload`.

### 3. Daily commands

| Command | What it does |
| --- | --- |
| `/local-models` or `/local-models status` | Live state, active model, and real context window of every server |
| `/local-models detect` | Switch the current session to whichever model is loaded in VRAM |
| `/local-models scan [lan\|tailscale\|all]` | Scan localhost (or LAN ARP / Tailscale peers) for unmanaged running servers |
| `/local-models start [server[:model]]` | Warm up a server (or the active model) with VRAM lock & exclusivity |
| `/local-models stop [server\|all]` | Stop (or unload) one or all managed servers to free VRAM |
| `/local-models init` | Create a starter `~/.pi/agent/local-models.json` |

---

## Privacy

**`pi-local-models` never scans your filesystem.** Zero-config mode only probes `127.0.0.1` ports for servers you already started. LAN (`scanLan`) and Tailscale (`scanTailscale`) discovery are opt-in. Model paths and commands are only used when explicitly written in `~/.pi/agent/local-models.json` (or a trusted project `.pi/local-models.json`).

---

## Adapters

| Adapter | For | How it works |
| --- | --- | --- |
| `strata-runtime` | **Strata** (`strata` CLI) | Lists profiles, checks live status, waits if `starting`, stops sibling profiles, supports `launchFallbacks`. |
| `command` | **Any local binary or script** (`llama-server`, `vLLM`, custom `.sh`) | **Script mode** (`commands: { start, stop, status }`) or **managed daemon mode** (`start: { command, args }` in a detached process group with PID file + HTTP readiness probe). Supports optional `unloadCommand` to free VRAM without killing the daemon. |
| `http` | **Unmanaged / external endpoints** (`systemd`, Ollama, LM Studio, LAN, Tailscale) | Probe-only (never starts or kills the daemon). Supports optional `unloadCommand` (e.g. `["ollama", "stop", "qwen3"]`) to free VRAM when another exclusive server needs the GPU. |

---

## Configuration

- **Global**: `~/.pi/agent/local-models.json` (override with `PI_LOCAL_MODELS_CONFIG`)
- **Per-project** (loaded only in trusted Pi projects): `<project>/.pi/local-models.json` — set `"extendsGlobal": true` to merge with your global config instead of replacing it.
- **Schema**: [`schemas/local-models.schema.json`](./schemas/local-models.schema.json) · **Examples**: [`strata-dory-8gb.json`](./examples/strata-dory-8gb.json), [`llamacpp-vllm-exclusive.json`](./examples/llamacpp-vllm-exclusive.json).

| Field | Default | Purpose |
| --- | --- | --- |
| `vramGroup` / `exclusive` | `true` if group set | Prevent servers in the same GPU group from running at the same time |
| `unloadCommand` | — | Unload model from VRAM without killing an externally managed daemon (`http` or `command`) |
| `cooldownMs` | `2000` | Pause (ms) after stopping/unloading a conflicting server so VRAM is released |
| `stopOnExit` | `false` | On Pi quit, stop servers started by *this* Pi process (leave external daemons alone) |
| `stopOnDeselect` | `false` | Stop immediately on `model_select` instead of lazily on `before_agent_start` |
| `syncContextWindow` | `true` | Re-check live `contextWindow` before each agent turn and update if changed |
| `registerProvider` | `false` | Dynamically register probed models in Pi (keep `false` if declared in `models.json`) |
| `autoselect.enabled` / `onReasons` | `true` / `["startup", "new"]` | Auto-select the already-loaded model on fresh sessions |
| `discovery.enabled` / `scanLan` / `scanTailscale` | `true` when `servers` is empty / `false` / `false` | Localhost + opt-in LAN ARP and Tailscale peer discovery with multi-address deduplication |

Paths and command args expand `~`, `$HOME`, and `${ENV_VAR}`.

## Subagents

When spawning Pi subagents, pass `--no-extensions` (with explicit `-e` only for tools the subagent needs) so child processes inherit the parent's already-running model without repeating startup probes.

## Tests

```bash
npm test
```

## Credits

Inspired by:
- [matrixfede/pi-local-servers](https://github.com/matrixfede/pi-local-servers) — declarative local server lifecycle management, VRAM exclusivity, and `unloadCommand`.
- [Leo00703/pi-local-server](https://github.com/Leo00703/pi-local-server) — zero-config local/LAN/Tailscale discovery and live context window tracking.

## License

[MIT](./LICENSE)
