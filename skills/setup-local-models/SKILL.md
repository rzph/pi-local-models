---
name: setup-local-models
description: Configure ~/.pi/agent/local-models.json (and models.json if needed) for pi-local-models without blindly scanning the user's filesystem.
disable-model-invocation: true
---

# Setup `pi-local-models`

Configure `~/.pi/agent/local-models.json` for this machine so Pi can manage local LLM servers safely (VRAM exclusivity, on-demand startup, live auto-selection).

## Privacy rule (mandatory)

- **NEVER** crawl `~`, `/`, or arbitrary user directories looking for `.gguf` or model weights.
- Only inspect:
  1. `~/.pi/agent/models.json`, `~/.pi/agent/settings.json`, and any existing `~/.pi/agent/local-models.json`.
  2. Standard installed backend CLIs if present on `PATH` (`strata profile list`, `which llama-server vllm ollama`).
  3. GPU VRAM (`nvidia-smi --query-gpu=name,memory.total --format=csv,noheader`, `rocm-smi`, or Apple Silicon memory).
  4. Paths the user **explicitly provides** in this conversation.

## Steps

1. **Read the schema**: read `schemas/local-models.schema.json` inside the `pi-local-models` package so every generated key matches the exact schema.
2. **Inspect existing Pi config & CLIs**:
   - Check `~/.pi/agent/models.json` to see which local providers/models are already declared.
   - Check if `strata` is installed (`strata profile list`).
   - Check GPU VRAM to decide whether local servers must share a `vramGroup` with `"exclusive": true` (recommended whenever total VRAM < combined memory of the servers, e.g. 8–24 GB GPUs).
3. **Ask the user for missing details** (concise, concrete questions):
   - Which local models / launcher scripts / binaries they want managed (and their exact paths or commands, if not already managed by Strata).
   - Whether servers started by Pi should stay alive after Pi exits (`"stopOnExit": false`, fast reopen) or shut down on exit (`"stopOnExit": true`, free VRAM).
   - Whether any remote/LAN/already-managed endpoints (`adapter: "http"`) should also be included.
4. **Write `~/.pi/agent/local-models.json`** (or `<project>/.pi/local-models.json` with `"extendsGlobal": true` for project-specific overrides):
   - Use `strata-runtime` for Strata profiles (add `launchFallbacks` if the user uses named `strata launch` presets).
   - Use `command` (`commands: { start, stop, status }` for launcher scripts, or `start: { command, args }` + `probeUrl` for raw binaries like `llama-server` / `vllm`).
   - Use `http` for unmanaged / `systemd` / LAN / Tailscale endpoints — add `unloadCommand` (e.g. `["ollama", "stop", "<model>"]` or `["lms", "unload", "--all"]`) if it shares a `vramGroup` with another local backend.
   - Enable `discovery.scanLan` or `discovery.scanTailscale` only if the user explicitly asks to discover remote servers on their network.
   - Set `"registerProvider": false` for providers already declared in `~/.pi/agent/models.json`, or `"registerProvider": true` if the server should register its models dynamically.
   - Prefer `~` over hardcoded `/home/<user>` paths.
5. **Verify**:
   - Remind the user to run `/reload` (or restart Pi) and check `/local-models status`.
