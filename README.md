# dsh-delegation-mode

A DSH plugin that adds a **Delegate** chip to the chat composer, next to Vision. When the chip is on for a session:

- the main agent is told that delegation mode is on and which models it may use;
- every `subagent` call it makes runs on one of the models you selected;
- any other agent started in the chat, by `checkup`, `workflow` or any other tool, is switched to your default model when it is created;
- optionally (**Strict**), the main agent's own DSH file-writing and shell tools are denied, so it has to delegate. `run_code` stays callable: in the `ptc` preset it is the only tool the main agent can call directly, so denying it would block delegation. A program it runs can still touch files and processes directly. See [Limits](#limits). Claude Code's built-in tools are not covered either.

When the chip is off, the plugin does nothing. Subagents' own tool calls are never rewritten or denied.

Target: DSH 0.2.2 (web profile), with Claude as the main session through dsh-oh-my-claude 1.7.x. It also works with any other main model.

## Install

`dsh plugin` passes its arguments to pnpm in the profile's folder, so any pnpm package spec works.

From GitHub:

```powershell
dsh plugin --profile web add github:John-UNOwen/dsh-delegation-mode
```

From a local clone (pnpm copies the folder, so run it again after you change the code):

```powershell
dsh plugin --profile web add "file:C:/path/to/dsh-delegation-mode"
```

Either way the plugin mounts itself through its own `cordis.patch.yml`; you don't need to edit the profile. Restart DSH web to load it. There is no build step: `lib/` is the shipped code.

To use models other than the session's own, turn on the subagent model policy as shown in [Which models can be selected](#which-models-can-be-selected).

To update a GitHub install, use `update`: the profile's lockfile pins the commit, so running `add` again keeps the old one. Then restart DSH web.

```powershell
dsh plugin --profile web update dsh-delegation-mode
```

To uninstall:

```powershell
dsh plugin --profile web remove dsh-delegation-mode
```

## Use

1. Click **Delegate** in the composer to turn it on for the current session. While it is on and you have not picked models for this chat, the first allowed model is used, including a session that starts with `defaultEnabled` and one that gets its list from **Use the allowed models in this chat**. Unticking every model leaves the list empty.
2. Click the arrow next to it to pick models (several are allowed) and to turn **Strict** on or off. The chip shows the selection, e.g. `Delegate · 2 models`. On a narrow composer it shows only the icon.
3. The first model you tick is the default. The menu marks it when more than one is selected.
4. A ticked model that accepts reasoning efforts gets a picker next to it. **Default** leaves the effort to the model; any other choice is what its subagents run at.

What happens to each `subagent` call from the main agent:

| The call names | Result |
|---|---|
| no `provider`/`model` | runs on the default model |
| a selected model | kept |
| any other model, or only one of `provider`/`model` | replaced by the default model; the tool result says so |

If the chip is on but no model is selected (none allowed, or you unticked them all), calls are not rewritten and the note tells the main agent so.

### Reasoning effort

A subagent on an explicitly chosen model does not inherit the main chat's effort; DSH uses the model's own default. The picker changes that per model:

| The call | Effort it runs at |
|---|---|
| names a selected model with its own `reasoning_effort` | the call's |
| names a selected model without one | the one you picked, else the model's default |
| is given or switched to the default model | the one you picked for that model, else its default; any effort the call named is dropped, since it belonged to another model |

The choices come from the model's adapter (`llm.resolveModelInfo`), the same list as the composer's effort menu. Under `llm-pi-ai`, a model whose id is in pi-ai's built-in catalog for that provider gets its efforts from there, so most imported models need nothing. A model that has no efforts shows no picker. For a model the catalog doesn't know, declare them on the model (or with the reasoning switch in the model's row in Settings → Models), mapping each DSH effort id to the value the server takes:

```yaml
opencode:
  models:
    - id: deepseek-v4.1-flash
      reasoningEfforts:
        off: null
        low: low
        medium: medium
        high: high
```

Whether the server honours them is up to the provider.

A `defaultModels` effort is checked against the same list. If the model does not report it, or its list cannot be read, the plugin does not use it, logs a warning once for that model and effort, and leaves it out of the note. A failed or timed-out read is retried after 5 seconds.

An effort you picked is dropped the same way, without a warning, once the model no longer reports it. Calls and the menu wait at most a quarter of a second for a model's list, then use the last one read.

State is kept in memory per session. A restart puts every session back to the config defaults. At most 1000 sessions are remembered: past that the oldest session's state is dropped, with one warning in the DSH log. The chip fetches the state again when its window regains focus and when its connection to DSH comes back, so two windows on one session stay close to in sync and a DSH restart shows up in an open chat.

## Which models can be selected

The menu lists the `allowedModels` of `subagent-model-selection-settings` as they are now, in every chat: new, old, continued or imported. Change the setting and the next delegation in any chat follows it. A selected model that is not in it (from `defaultModels`, or removed since) is shown under "Not in allowedModels (ignored)" and is not used. If none of the selected models is left, the first allowed one is used. Unticking an ignored model removes only that one from the list. Ticking or unticking an allowed model saves the allowed models that are then ticked, which drops the ignored ones.

If a model is removed while a `subagent` call for it waits in the concurrency limiter's queue, that call fails and says so. Turning the chip off or unticking the model does not affect calls already waiting.

Any non-empty `provider` and `model` ids are accepted, as in DSH's `assertAllowedModelRoutes`. The ids are stored and sent to DSH unchanged. Where an id is shown to the main agent (the note, a replaced-route tool result, an error), control characters and line breaks become spaces, runs of whitespace collapse, and a label longer than 200 characters is cut with `...`.

### Chats with an older list

DSH itself works differently. It saves `allowedModels` in a chat when the chat starts, never updates that copy, and refuses a `subagent` call that names a model the copy lacks. A continued or forked chat copies the source's list too. This plugin works around that while the chip is on:

- a model the saved list has is named in the call, as usual;
- for any other model in your settings, the plugin takes the model out of the call, so DSH creates the child on the chat's own model, then switches the child before its first prompt. If the switch fails, the call fails.

The second way is also used when the `subagent` tool takes no `provider` and `model`. DSH adds those arguments only with `modelSelection: true` on the tool's entry. Its web presets set that; its base preset does not. The note then names the default model and tells the main agent not to pass one.

This deliberately bypasses DSH's rule that a chat keeps the list it started with. The limit is your current settings instead, so removing a model from `allowedModels` also stops delegating to it in old chats. With the chip off nothing changes: DSH applies the saved list.

`list_subagent_models` is DSH's own tool and still shows the saved list. When a selected model is not in it, or the chat has no saved list, the note tells the main agent to go by the note.

If selection is off (`enabled: false`) the menu falls back to the chat's saved list, and is empty when it has none. If selection is on but `allowedModels` is empty, the menu is empty in every chat and the plugin rewrites nothing. DSH then applies the chat's saved list to a model the main agent names itself.

To offer models, set this in your profile's `cordis.patch.yml`, or use DSH's Subagent settings:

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

## Config

Set these in the profile's `cordis.patch.yml` under the `dsh-delegation-mode` entry.

| Field | Default | Meaning |
|---|---|---|
| `defaultEnabled` | `false` | Chip state for a session nobody has toggled. |
| `defaultModels` | `[]` | Models selected by default (`{ provider, model, reasoningEffort? }` list). `reasoningEffort` is the effort picked for that model and must be one the model reports: one it does not is dropped with a warning. Only the ones in the current `allowedModels` are used. If none is usable, the first allowed model is used, unless every model was unticked for that chat. Any non-empty `provider` and `model` ids work, as DSH accepts them. Duplicate entries are dropped with a warning. |
| `defaultStrict` | `false` | Strict mode for a session nobody has toggled. |
| `toolNames` | `["subagent"]` | Delegation tools whose calls get rewritten. `subagent_fork` takes no `provider`/`model`, so leave it out. |
| `strictTools` | `write`, `edit`, `apply_patch`, `str_replace_editor`, `pwsh`, `bash`, `terminal_send` | Tools denied to the main agent in strict mode. `run_code` is left out because in the `ptc` preset it is the only tool the main agent can call directly, so denying it would block delegation. Set it to `[]` to deny nothing. The note then says that no tools are configured to be denied. |
| `noteText` | `""` | Replaces the note sent to the main agent. `{models}` and `{tool}` are filled in. |

## How it works

| Part | Hook |
|---|---|
| Note to the main agent | `systemPrompt.context`. DSH sends it as part of the runtime-context snapshot, which oh-my-claude passes to Claude. It is sent again only when it changes. |
| Model rewrite | `tools/execute` with `prepend: true`. It replaces `exec.arguments` before `dsh-subagent-concurrency-limit` reads the provider to pick a lane. It also sets `reasoning_effort` as described above. |
| Models the saved list lacks | A second `tools/execute` listener, kept innermost so the limiter still sees the provider, removes `provider`, `model` and `reasoning_effort` from the call after checking them with `llm.resolveCallConfig`. `agent/created` then calls `agent.model.select(...)` on the child. An `AsyncLocalStorage` ties each call to its own child, so parallel calls do not mix. |
| Effort choices | `llm.resolveModelInfo(provider, model).reasoning`, read for selected models and ones with an effort set, and cached for a minute per model. A failed or timed-out read is retried after 5 seconds, with the last list read used meanwhile. The picker is left out until a read has succeeded. |
| Agents started by other tools | `agent/created`, for a newly created child anywhere under the chat, except a fork seeded with its parent's history (`header.isSeeded`). A child not on a selected model gets `agent.model.select(...)` with the default model and its effort: the same `model/selection` event the composer's model switch writes. DSH fires the hook after the child's setup and before its first prompt. |
| "Model was replaced" note | `tools/post-execute`, added to the subagent tool's result when the call succeeded. |
| Strict mode | `tools/pre-execute`, returns `deny` for the root agent only. |
| Model list | `subagentModelSelection.current()`, the live settings. DSH marks that method `private` and has no public equivalent, so a DSH update can remove it. The plugin then logs a warning and uses each chat's saved list. The chat's saved list is read through the plugin's own `dsh-delegation-mode/policy` projection, which folds its `subagent/model-selection-policy` events. |
| Chip | `conversation.input.right`, order 41 (Vision is 40), talking to the host over the `/dsh-delegation-mode` RPC channel. |

See [docs/spikes.md](docs/spikes.md) for the source references behind each choice.

## Limits

- **Strict mode covers only the tools in `strictTools`.** Claude's own Edit, Write and Bash run inside the Claude CLI and never reach DSH. Strict mode denies DSH's named tools and tells Claude in the note not to edit or run commands with any other tool. An empty `strictTools` list denies nothing, and the note says so instead of listing tools as denied. To enforce it for Claude, set oh-my-claude's `builtinTools` to leave out Edit, Write and Bash. That setting applies to every Claude session, not just delegating ones.
- **Strict mode leaves `run_code` callable.** In DSH's `ptc` preset, `run_code` is the only tool the main agent can call directly. Denying it would leave the main agent with no tool and block delegation, so it is not in the default `strictTools`. A `run_code` program can still touch files and processes directly under the OS sandbox, and DSH's hooks never see those operations. Tool calls the program makes with a denied tool still go through `tools/pre-execute` and are denied. The note tells the model not to use `run_code` to make changes, but nothing enforces that. Adding `run_code` to `strictTools` blocks delegation in a `ptc` chat.
- **A scheduled task can leave strict mode.** `schedule_create` and `schedule_edit` can target a new session (`new` or `new_once`). That session starts from the config defaults, so unless `defaultEnabled` and `defaultStrict` are both `true`, its agent has every DSH tool and its own model. DSH tells agents to schedule only when you ask, but nothing enforces that. To close it, set both defaults to `true`, or add the two tools to `strictTools`, which also blocks ordinary reminders.
- **Tools that start their own agents** (`workflow`, dsh-inspect's `checkup`, `fix` and `review`, and others) are not rewritten or denied, but each agent they start is switched to your default model when it is created, even one a tool asked for by name. The tool's own output may still name the model it asked for; the child's chat shows the one it ran on. The default model always comes from your current `allowedModels`.
  - A fork (`subagent_fork`) that starts with a copy of the conversation keeps the parent's model, since its history may not fit or suit another model.
  - A child that already runs on a selected model keeps it, and gets the effort you picked for that model if it has none of its own.
  - If the default model takes no images, DSH replaces any image sent to a switched child with a text placeholder, so the child can't see it. Pick a default model that takes images if your tools send them.
  - dsh-subagent-concurrency-limit places these children on their new provider's lane at their first request, not before it. Its baton still makes them take turns. With the baton off, their first step is not counted against that lane's limit. Children of `subagent` calls are on the right lane from the start.
- A child that existed before the chip was turned on keeps its model when it is resumed.
- In a subagent's own chat the chip is hidden once the browser has loaded the parent session's subagent list. Before that it may show, but the host ignores it for children.
- The tool-call card shows the arguments the model sent, not the rewritten ones. A switched child may be labelled with the chat's own model, which it was created on. The child session shows the model it really ran on.
- A Claude tool call made outside a live DSH turn skips DSH's hooks (oh-my-claude runs the tool directly). Delegation happens inside a turn, so this does not normally apply.

## Develop

```powershell
npm install
```

```powershell
npm run check
```

`check` syntax-checks every file in `lib/` and runs the tests in `test/`: the pure logic (`core.test.js`), the hooks and RPC channel through a fake DSH context (`host.test.js`), the RPC channel's HTTP limits on a loopback server (`rpc-channel.test.js`), and the client bundle loaded through a stub module loader (`client.test.js`).

## Manual test checklist

Run these in a test folder after installing.

1. Chip off: ask Claude to delegate a small file write. The child runs on Claude, as before.
2. Chip on with `opencode/deepseek-v4.1-flash`: same request. The child session shows `provider: opencode`.
3. Two models selected: ask Claude to use the second one by name. It is kept. Ask for a model that is not selected: it is replaced, and the tool result says so.
4. Concurrency limiter: select a Strata model and start two subagents. The baton still runs one at a time.
5. Strict on in a `standard`-preset chat, with a main model that uses DSH's tools (a DeepSeek model, or Claude with `builtinTools` leaving out Edit, Write and Bash): ask it to edit a file. The `edit` call is denied and it delegates. With Claude's default `builtinTools` there is no DSH `edit` call to deny. Check instead that Claude follows the note and delegates.
6. Strict on in a `ptc`-preset chat: ask it to edit a file. `run_code` is not denied and the child runs on the selected model. A `write` or `pwsh` call from inside the program is denied.
7. A child that writes files is not denied.
8. Chip on: ask Claude for a `checkup` (dsh-inspect) or a `workflow`. Each child chat shows `provider: opencode`.
9. Two sessions open: toggling one does not change the other.
10. In a chat started before a model was added to `allowedModels`: tick that model and delegate. The child's first request runs on it.
11. Restart DSH with the chat open: the chip goes back to the config defaults without a page reload.

## License

MIT. `lib/rpc-channel.js` is adapted from [dsh-pause](https://github.com/better-er/dsh-pause) (MIT); its notice is in [LICENSE](LICENSE).
