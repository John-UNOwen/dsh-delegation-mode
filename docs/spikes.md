# Phase 0 spikes

The plan asked for five throwaway hooks. Each question could be answered by reading the DSH 0.2.2-rc.5 source installed at `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\`, so the answers below come from the code, with file references. None of them has been checked in a running DSH yet. The manual test checklist in the README covers that.

## 1. Does an argument rewrite reach the child?

Yes, if the arguments object is replaced, not changed in place.

- `dsh-tools/src/pipeline.ts` `createExecution`: the arguments are snapshotted and `deepFreeze`d, so `exec.arguments.provider = ...` throws in strict mode.
- The execution object itself is a plain spread (`{ ...base, arguments }`) and is not frozen until `notifyResult`, after the body ran.
- `dispatch` passes the same object (`mutableExec`) through the `tools/execute` waterfall, and `dispatchToolBody` calls `tool.execute(exec.arguments, exec)` at the end of it.

So a `tools/execute` listener that does `exec.arguments = { ...exec.arguments, provider, model }` before `next()` changes what the subagent tool reads. `dsh-tool-subagent` then builds the child's `agentOptions` from those fields (`requestedAgentOptions`).

Note: `PreToolDecision` has no rewrite option ("Input rewriting is excluded because arguments are already logged and presented"). The tool-call card and log keep showing the original arguments; the child session shows the real provider.

## 2. Do the hooks fire for Claude's calls?

Yes, during a live turn.

- `dsh-oh-my-claude/src/mcp.ts` `handleRpc`: a `tools/call` from Claude goes to `relay(...)` first. The relay hands the call to DSH, which "runs the tool itself and renders it natively", so it goes through the normal pipeline: `tools/pre-execute`, `tools/execute`, `tools/post-execute`, with `exec.agent` set.
- Outside a live turn (no relay), the bridge calls `tool.execute(args, exec)` directly. That path skips every hook. It only happens when no DSH turn is running for the session, which is not the delegation case.

## 3. Hook order with the concurrency limiter

`dsh-subagent-concurrency-limit/src/index.ts` registers two `tools/execute` listeners:

- one with `{ prepend: true }` that only tracks tool time;
- the lane listener, **without** `prepend`, which reads `exec.arguments.provider` to pick the lane.

Registering the rewrite with `{ prepend: true }` puts it ahead of every non-prepended listener, so the lane listener always sees the rewritten provider. Order relative to the limiter's own prepended listener does not matter, because that one does not read the arguments.

## 4. Does a per-step note reach Claude?

Use `ctx.systemPrompt.context(...)`, not `agent/pre-step`.

- `dsh-system-prompt`: a `PromptContext` is "dynamic model context materialized as a durable user-role snapshot". Its `text` function runs at every assembly and gets `context.agent` (the same thing `dsh-tool-subagent` uses for its depth note).
- `dsh-agent-loop/src/agent.ts`: the snapshot is added to the step's messages only when the rendered context changed (`runtimeContext.project`).
- `dsh-oh-my-claude/src/context-sources.ts`: snapshot messages have `source.kind: "runtime-context"`. The plugin classifies them as `runtime`, which it says is "never to be withheld", and `buildPrompt` sends them to Claude as part of the turn.

So the note reaches Claude on the first step after the toggle changes, and Claude keeps it in its own conversation from then on. Turning the toggle off changes the snapshot again. DSH re-sends the whole snapshot without the note, headed "It replaces earlier versions of this context" (`dsh-agent-loop/src/runtime-context.ts`), so Claude is told the old note no longer applies.

Appending a user message in `agent/pre-step` (what dsh-pause does) would also work, but it would add a visible user row to the chat on every step.

## 5. Where does the model list come from?

From the session's model-selection policy.

- `dsh-tool-subagent/src/model-selection-settings.ts`: when a top-level session is created and the setting is on, it appends a `subagent/model-selection-policy` event with `allowedModels` copied from the `subagent-model-selection-settings` config. Child sessions copy their parent's.
- `dsh-tool-subagent/src/model-selection.ts` `assertAllowedModelSelection`: any explicit `provider`/`model` outside that list fails with "child LLM route ... is not allowed for this Session".

So the dropdown can only usefully offer the routes in the session's policy. The plugin reads it by registering the same projection key (`subagentModelSelectionPolicy`, stateVersion 1). The projection registry reference-counts a shared key (`dsh-session-projection/src/index.ts`, `register`).

Consequences:

- Only models in `allowedModels` (today: `opencode/deepseek-v4.1-flash`) can be used. To offer a Strata model, add it to `allowedModels` in the profile's `cordis.patch.yml`.
- The policy is recorded when the session is created. A session created before a change to `allowedModels` keeps its old list.
- The plugin config's `models` list is a fallback for a session with no recorded policy. Such a session can only select its parent's route, so selecting anything else there will fail in the subagent tool.

## Other findings

- `subagent_fork` uses the `fork` provider without `modelSelection`, so it cannot take a `provider`/`model` at all. Leave it out of `toolNames`.
- Strict mode can deny DSH's own tools (`write`, `edit`, `apply_patch`, `str_replace_editor`, `pwsh`, `bash`, `terminal_send`). Claude Code's built-in Edit/Write/Bash do not go through DSH. They are only covered if oh-my-claude's `builtinTools` leaves them out, which is a global setting for every Claude session.
