# dsh-delegation-mode

A DSH plugin that adds a **Delegate** chip to the chat composer, next to Vision. When the chip is on for a session:

- the main agent is told that delegation mode is on and which models it may use;
- every `subagent` call it makes runs on one of the models you selected;
- optionally (**Strict**), the main agent's own DSH file-writing and shell tools are denied, so it has to delegate.

When the chip is off, the plugin does nothing. Subagents are never affected.

Target: DSH 0.2.2 (web profile), with Claude as the main session through dsh-oh-my-claude 1.7.x. It also works with any other main model.

## Install

```powershell
dsh plugin --profile web add github:<your-github>/dsh-delegation-mode
```

Then fully restart DSH.

There is no build step: `lib/` is the shipped code.

## Use

1. Click **Delegate** in the composer to turn it on for the current session. If no model is selected yet, the first available one is picked.
2. Click the arrow next to it to pick models (several are allowed) and to turn **Strict** on or off. The chip shows the selection, e.g. `Delegate · 2 models`.
3. The first selected model is the default. The menu marks it when more than one is selected.

What happens to each `subagent` call from the main agent:

| The call names | Result |
|---|---|
| no `provider`/`model` | runs on the first selected model |
| a selected model | kept |
| any other model | replaced by the first selected model; the tool result says so |

State is kept in memory per session. A restart puts every session back to the config defaults.

## Which models can be selected

The menu lists the session's **subagent model-selection policy**: the `allowedModels` of `subagent-model-selection-settings`, copied into the session when it was created. DSH refuses any other route for that session, so the plugin does not offer one.

To offer more models, add them to your profile's `cordis.patch.yml`, then start a new session:

```yaml
- id: subagent-model-selection-settings
  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
  config:
    enabled: true
    allowedModels:
      - provider: opencode
        model: deepseek-v4.1-flash
      - provider: strata-llm
        model: qwen3.8-flash-next-iq3_xxs
```

A session created before this change keeps its old list.

## Config

Set these in the profile's `cordis.patch.yml` under the `dsh-delegation-mode` entry.

| Field | Default | Meaning |
|---|---|---|
| `defaultEnabled` | `false` | Chip state for a session nobody has toggled. |
| `defaultModels` | `[]` | Models selected by default (`{ provider, model }` list). |
| `models` | `[]` | Models to offer when a session has no recorded policy. Such a session can only delegate to its own route, so this is rarely useful. |
| `defaultStrict` | `false` | Strict mode for a session nobody has toggled. |
| `toolNames` | `["subagent"]` | Delegation tools whose calls get rewritten. `subagent_fork` takes no `provider`/`model`, so leave it out. |
| `strictTools` | `write`, `edit`, `apply_patch`, `str_replace_editor`, `pwsh`, `bash`, `terminal_send` | Tools denied to the main agent in strict mode. |
| `noteText` | `""` | Replaces the note sent to the main agent. `{models}` and `{tool}` are filled in. |

## How it works

| Part | Hook |
|---|---|
| Note to the main agent | `systemPrompt.context`. DSH sends it as part of the runtime-context snapshot, which oh-my-claude passes to Claude. It is sent again only when it changes. |
| Model rewrite | `tools/execute` with `prepend: true`. It replaces `exec.arguments` before `dsh-subagent-concurrency-limit` reads the provider to pick a lane. |
| "Model was replaced" note | `tools/post-execute`, added to the subagent tool's result. |
| Strict mode | `tools/pre-execute`, returns `deny` for the root agent only. |
| Model list | the session's `subagentModelSelectionPolicy` projection, shared with dsh-tool-subagent. |
| Chip | `conversation.input.right`, order 41 (Vision is 40), talking to the host over the `/dsh-delegation-mode` RPC channel. |

See [docs/spikes.md](docs/spikes.md) for the source references behind each choice.

## Limits

- **Strict mode does not cover Claude Code's built-in tools.** Claude's own Edit, Write and Bash run inside the Claude CLI and never reach DSH. Strict mode only denies DSH's tools, and tells Claude in the note not to edit or run commands itself. To enforce it for Claude, set oh-my-claude's `builtinTools` to leave out Edit, Write and Bash. That setting applies to every Claude session, not just delegating ones.
- The tool-call card shows the arguments the model sent, not the rewritten ones. The child session shows the model it really ran on.
- A Claude tool call made outside a live DSH turn skips DSH's hooks (oh-my-claude runs the tool directly). Delegation happens inside a turn, so this does not normally apply.

## Develop

```powershell
npm install
```

```powershell
npm run check
```

`check` syntax-checks every file in `lib/` and runs the tests in `test/`: the pure logic (`core.test.js`) and the hooks and RPC channel through a fake DSH context (`host.test.js`).

## Manual test checklist

Run these in a test folder after installing.

1. Chip off: ask Claude to delegate a small file write. The child runs on Claude, as before.
2. Chip on with `opencode/deepseek-v4.1-flash`: same request. The child session shows `provider: opencode`.
3. Two models selected: ask Claude to use the second one by name. It is kept. Ask for a model that is not selected: it is replaced, and the tool result says so.
4. Concurrency limiter: select a Strata model and start two subagents. The baton still runs one at a time.
5. Strict on: ask Claude to edit a file with DSH's `edit` tool. The edit is denied and it delegates. (Claude's built-in Edit is not covered; see Limits.)
6. A child that writes files is not denied.
7. Two sessions open: toggling one does not change the other.
8. Restart DSH: the chip goes back to the config defaults.

## License

MIT. `lib/rpc-channel.js` is copied from [dsh-pause](https://github.com/better-er/dsh-pause) (MIT).
