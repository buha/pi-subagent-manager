![pi-subagent-manager](https://raw.githubusercontent.com/championswimmer/pi-subagent-manager/main/assets/banner.png)

[![npm version](https://img.shields.io/npm/v/pi-subagent-manager.svg)](https://www.npmjs.com/package/pi-subagent-manager)
[![npm downloads](https://img.shields.io/npm/dm/pi-subagent-manager.svg)](https://www.npmjs.com/package/pi-subagent-manager)
[![GitHub stars](https://img.shields.io/github/stars/championswimmer/pi-subagent-manager?style=social)](https://github.com/championswimmer/pi-subagent-manager/stargazers)
[![CI](https://github.com/championswimmer/pi-subagent-manager/actions/workflows/tests.yml/badge.svg?branch=main)](https://github.com/championswimmer/pi-subagent-manager/actions/workflows/tests.yml)
[![codecov](https://codecov.io/gh/championswimmer/pi-subagent-manager/branch/main/graph/badge.svg)](https://codecov.io/gh/championswimmer/pi-subagent-manager)

Let pi hand work to helper agents in parallel. Watch what they're doing, give them more direction, or pick up a finished agent's conversation.

## Install

```bash
pi install npm:pi-subagent-manager
```

Requires pi **0.99.2+**.

## Why use it

- Hand independent jobs to helper agents that run in parallel.
- Watch any agent live in a nested agent tree.
- Steer a running agent with more direction, or resume it after it finishes.
- Choose `fork:` to share your conversation or `fresh:` to start clean.
- Six bundled roles, with per-role model, tools, and instructions you can change, plus custom agents.

## How to use

![Pi running parallel agents, browsing a nested agent tree, steering a writer, and watching passing tests](https://raw.githubusercontent.com/championswimmer/pi-subagent-manager/main/docs/assets/subagent-manager-demo.gif)

A real Pi session with a customized footer and Nerd Font: parallel work, nested delegation, watching, and steering. [Recording details](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/demo.md) (37 seconds; pauses shortened).

### Start using it

Ask pi to delegate in plain language:

> Have a reviewer check my last commit while a researcher looks up how this repo handles retries.

Or start an agent yourself:

```text
/agents fork:coder fix the failing auth test
```

`fork:` includes your current conversation. Use `fresh:` instead for a task that needs no conversation history.

The **Agents** widget above the input shows what's running. Open `/agents tree`, select an agent, and press **Enter** to watch it. Type in the **Steer** input to give it more direction or resume it after it finishes. Results also return to the main agent.

### Pick a model and effort per agent

No agent type is needed to choose a model. Say it in plain language:

> Launch a qwen4 agent on medium effort to profile the parser.

The main agent passes `model: "qwen4"` and `thinking: "medium"` to `agent_spawn`. The model phrase is matched against every model pi can use: provider, model id, display name, endpoint `host:port`, and a `local` tag for models served from this machine or the LAN (llama.cpp, Ollama, LM Studio and similar). So `qwen4`, `local qwen`, `opus` and `8001` all work as long as they pick out one model. If a phrase matches more than one, the spawn fails with the list of candidates so the agent can choose or ask you. A tie goes to the model in `/scoped-models`, then the current model.

Pin phrases you use often in `~/.pi/agent/subagent-manager/model-aliases.json` (or `.pi/subagent-manager/model-aliases.json` in a project). Values are model phrases too, so they keep working when a local server loads a different quantisation:

```json
{ "qwen4": "local qwen4", "big": "anthropic/claude-opus-5" }
```

Change a running or finished agent later with `agent_configure` ("switch the parser agent to high effort"). A running agent switches on its next model request. `agent_models` lists the models an agent can use. An explicitly chosen model overrides the type's model list, the model selection setting and `/scoped-models`. Effort is clamped to what the model supports.

### Bundled agents

| Agent        | Use it for                              |
| ------------ | --------------------------------------- |
| `architect`  | Plans, tradeoffs, coordinating helpers  |
| `coder`      | Implementation and debugging            |
| `researcher` | Codebase and web research               |
| `reviewer`   | Finding correctness and security issues |
| `tasker`     | Small jobs and quick lookups            |
| `writer`     | Drafting and editing prose              |

They use your current model until you configure preferences. Open `/agents types` to change a role's model, tools, or instructions, or [add your own agent](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/custom-agents.md).

## Settings and safety

Open `/agents` to change delegation mode, limits, and display settings; save with **Ctrl+S**. Experimental options are marked **[labs]** in their help. **[lab] Subagent extensions** opens a per-extension chooser (Space/Enter toggles, Esc returns); **Save and apply** persists the selection for new subagent sessions. It lists auto-discovered `.ts`/`.js` files and subdirectory entry points in Pi’s agent-dir `extensions/` (honoring `PI_CODING_AGENT_DIR`), trusted project `.pi/extensions/`, and configured/package files—not CLI-only/inline/built-in extensions; see [limitations](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/subagent-extension-limitations.md).

**[lab] Fork history summaries** is off by default. With a housekeeping model selected, forks inherit a bounded sequence of sampled activity lines rather than the parent transcript; fresh agents are unchanged. For subagents, history reuses the same housekeeping lines as the live labels; it does not make a separate history request. The live-label display can be on or off independently: if it is off but fork history is on, housekeeping still generates lines for history. Collection also adds background model calls for the main agent, but forks never request or wait for a summary. History may be incomplete (including before the setting was enabled), and missing history never falls back to the transcript.

Agents share your working directory and OS permissions: **tool policies are not a sandbox**. Don't run multiple subagent extensions together — they clash on `/agents`.

## Documentation

- [Commands and navigation](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/tools-and-ui.md#commands) — watching, steering, stopping, and keyboard shortcuts
- [Settings](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/settings.md) — models, tool access, limits, and experimental features
- [Custom agents](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/custom-agents.md) · [Bundled roles](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/default-agents.md)
- [Importing agents](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/importing-agents.md) from other subagent packages
- [Development](https://github.com/championswimmer/pi-subagent-manager/blob/main/docs/development.md) · [Changelog](CHANGELOG.md)

[MIT license](LICENSE)

## Check out my other Pi extensions

- [![pi-cache-graph](https://img.shields.io/badge/📊_pi--cache--graph-orange?style=flat-square)](https://github.com/championswimmer/pi-cache-graph) — Real-time prompt cache hit rates and token metrics.
- [![pi-checklist](https://img.shields.io/badge/✅_pi--checklist-teal?style=flat-square)](https://github.com/championswimmer/pi-checklist) — Session task checklist with dependencies and a TUI renderer.
- [![pi-context-decisions](https://img.shields.io/badge/🧠_pi--context--decisions-indigo?style=flat-square)](https://github.com/championswimmer/pi-context-decisions) — Selects relevant skills and optionally filters tools for each task.
- [![pi-context-prune](https://img.shields.io/badge/✂️_pi--context--prune-green?style=flat-square)](https://github.com/championswimmer/pi-context-prune) — Prunes verbose tool outputs from context while preserving history.
- [![pi-context-usage](https://img.shields.io/badge/🪟_pi--context--usage-purple?style=flat-square)](https://github.com/championswimmer/pi-context-usage) — Dot-grid visualization of context window token usage.
- [![pi-gauge](https://img.shields.io/badge/⚡_pi--gauge-yellow?style=flat-square)](https://github.com/championswimmer/pi-gauge) — Live tokens/sec and TTFT in the status bar.
- [![pi-subagent-manager](https://img.shields.io/badge/🤖_pi--subagent--manager-blue?style=flat-square)](https://github.com/championswimmer/pi-subagent-manager) — Delegate work to parallel subagents and monitor their progress.
