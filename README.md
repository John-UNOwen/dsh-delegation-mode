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

State is kept in memory per session. A restart puts every session back to the config defaults. At most 1000 sessions are remembered: past that the oldest session's state is dropped, with one warning in the DSH log. The chip fetches the state again when its window regains focus, so two windows on one session stay close to in sync.

## Which models can be selected

The menu lists the session's **subagent model-selection policy**: the `allowedModels` of `subagent-model-selection-settings`, copied into the session when it was created. DSH refuses any other route for that session, so the plugin never selects or rewrites to one. A selected model the session does not allow (from `defaultModels`, say) is shown under "Not allowed in this session (ignored)" and is not used.

Any non-empty `provider` and `model` ids are accepted, as in DSH's `assertAllowedModelRoutes`. The ids are stored and sent to DSH unchanged. Where an id is shown to the main agent (the note, a replaced-route tool result, an error), control characters and line breaks become spaces, runs of whitespace collapse, and a label longer than 200 characters is cut with `...`.

DSH records that list once, when a fresh chat's first agent starts, and only while `subagent-model-selection-settings` has `enabled: true`. Without a recorded list, DSH lets a child run only on the parent's own route, so the menu is empty, says why, and the plugin rewrites nothing. A chat has no list when:

- it started before `enabled: true` was set, or was imported;
- it was continued or forked from a chat that had none. A continued or forked chat copies the source log through the fork point, including its `subagent/model-selection-policy` event, so it keeps the list the source recorded;
- it started while selection was off.

Start a new chat to get the current list. A chat that has not sent its first message yet shows the list it is about to get.

For an existing chat in the first two cases, the menu has **Use the allowed models in this chat**. It records the current `allowedModels` in that chat, the same event DSH writes at the start of a fresh chat. This is permanent: DSH keeps the first list a chat records, so a later change to `allowedModels` does not reach that chat. Subagents created afterwards inherit it. An existing subagent with no list of its own picks it up when DSH next creates its agent (a resume, for example), because DSH copies the parent's list on `agent/created`. It is never done without the click.

To offer models, set this in your profile's `cordis.patch.yml`, then start a new session:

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
| `defaultModels` | `[]` | Models selected by default (`{ provider, model, reasoningEffort? }` list). `reasoningEffort` is the effort picked for that model and must be one the model reports: one it does not is dropped with a warning. Each session uses only the ones its policy allows. If none is usable, the first allowed model is used until a model list is chosen for that chat. Any non-empty `provider` and `model` ids work, as DSH accepts them. Duplicate entries are dropped with a warning. |
| `defaultStrict` | `false` | Strict mode for a session nobody has toggled. |
| `toolNames` | `["subagent"]` | Delegation tools whose calls get rewritten. `subagent_fork` takes no `provider`/`model`, so leave it out. |
| `strictTools` | `write`, `edit`, `apply_patch`, `str_replace_editor`, `pwsh`, `bash`, `terminal_send` | Tools denied to the main agent in strict mode. `run_code` is left out because in the `ptc` preset it is the only tool the main agent can call directly, so denying it would block delegation. Set it to `[]` to deny nothing. The note then says that no tools are configured to be denied. |
| `noteText` | `""` | Replaces the note sent to the main agent. `{models}` and `{tool}` are filled in. |

## How it works

| Part | Hook |
|---|---|
| Note to the main agent | `systemPrompt.context`. DSH sends it as part of the runtime-context snapshot, which oh-my-claude passes to Claude. It is sent again only when it changes. |
| Model rewrite | `tools/execute` with `prepend: true`. It replaces `exec.arguments` before `dsh-subagent-concurrency-limit` reads the provider to pick a lane. It also sets `reasoning_effort` as described above. |
| Effort choices | `llm.resolveModelInfo(provider, model).reasoning`, cached for a minute per model. A failed or timed-out read is retried after 5 seconds, and the picker is left out until a read succeeds. |
| Agents started by other tools | `agent/created`, for a newly created child anywhere under the chat, except a fork seeded with its parent's history (`header.isSeeded`). A child not on a selected model gets `agent.model.select(...)` with the default model and its effort: the same `model/selection` event the composer's model switch writes. DSH fires the hook after the child's setup and before its first prompt. |
| "Model was replaced" note | `tools/post-execute`, added to the subagent tool's result. |
| Strict mode | `tools/pre-execute`, returns `deny` for the root agent only. |
| Model list | the plugin's own `dsh-delegation-mode/policy` projection, folding the session's `subagent/model-selection-policy` events. |
| Chip | `conversation.input.right`, order 41 (Vision is 40), talking to the host over the `/dsh-delegation-mode` RPC channel. |

See [docs/spikes.md](docs/spikes.md) for the source references behind each choice.

## Limits

- **Strict mode covers only the tools in `strictTools`.** Claude's own Edit, Write and Bash run inside the Claude CLI and never reach DSH. Strict mode denies DSH's named tools and tells Claude in the note not to edit or run commands with any other tool. An empty `strictTools` list denies nothing, and the note says so instead of listing tools as denied. To enforce it for Claude, set oh-my-claude's `builtinTools` to leave out Edit, Write and Bash. That setting applies to every Claude session, not just delegating ones.
- **Strict mode leaves `run_code` callable.** In DSH's `ptc` preset, `run_code` is the only tool the main agent can call directly. Denying it would leave the main agent with no tool and block delegation, so it is not in the default `strictTools`. A `run_code` program can still touch files and processes directly under the OS sandbox, and DSH's hooks never see those operations. Tool calls the program makes with a denied tool still go through `tools/pre-execute` and are denied. The note tells the model not to use `run_code` to make changes, but nothing enforces that. Adding `run_code` to `strictTools` blocks delegation in a `ptc` chat.
- **Tools that start their own agents** (`workflow`, dsh-inspect's `checkup`, `fix` and `review`, and others) are not rewritten or denied, but each agent they start is switched to your default model when it is created, even one a tool asked for by name. The tool's own output may still name the model it asked for; the child's chat shows the one it ran on. The default model always comes from your chat's allowed list.
  - A fork (`subagent_fork`) that starts with a copy of the conversation keeps the parent's model, since its history may not fit or suit another model.
  - A child that already runs on a selected model keeps it, and gets the effort you picked for that model if it has none of its own.
  - If the default model takes no images, DSH replaces any image sent to a switched child with a text placeholder, so the child can't see it. Pick a default model that takes images if your tools send them.
  - dsh-subagent-concurrency-limit picks each child's lane from its latest model switch before every step, so switched children still queue on their new provider's lane.
- A child that existed before the chip was turned on keeps its model when it is resumed.
- In a subagent's own chat the chip is hidden once the browser has loaded the parent session's subagent list. Before that it may show, but the host ignores it for children.
- **A chat DSH has not loaded looks like one that has not started.** `sessions.get` returns only live sessions, so after a restart, or before DSH loads a chat, the chip cannot read the list that chat recorded. When selection is on, both cases show the current `allowedModels`, and the menu says the chat is not loaded. A chat that has not started records the current list when its first agent starts. An existing chat has the list it recorded, or none, which the chip shows once DSH loads the chat. A model picked in the meantime that is not on that list is shown as ignored.
- The tool-call card shows the arguments the model sent, not the rewritten ones. The child session shows the model it really ran on.
- A Claude tool call made outside a live DSH turn skips DSH's hooks (oh-my-claude runs the tool directly). Delegation happens inside a turn, so this does not normally apply.

## Develop

```powershell
npm install
```

```powershell
npm run check
```

`check` syntax-checks every file in `lib/` and runs the tests in `test/`: the pure logic (`core.test.js`), the hooks and RPC channel through a fake DSH context (`host.test.js`), and the client bundle loaded through a stub module loader (`client.test.js`).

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
10. Restart DSH: the chip goes back to the config defaults.

## License

MIT. `lib/rpc-channel.js` is adapted from [dsh-pause](https://github.com/better-er/dsh-pause) (MIT); its notice is in [LICENSE](LICENSE).
