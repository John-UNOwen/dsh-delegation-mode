// Host half of dsh-delegation-mode.
//
// Per root session, when the composer's Delegate chip is on:
// - a runtime-context note tells the root agent to delegate and which models it may use;
// - `subagent` calls get a selected `provider`/`model` (tools/execute, before the concurrency
//   limiter reads the provider);
// - any other child agent in the chat's tree (started by `checkup`, `workflow` or any other tool)
//   is switched to the first selected model when it is created (agent/created), unless it already
//   runs on a selected one;
// - in strict mode, the tools in `strictTools` (DSH's file-writing, shell and code-running tools)
//   are denied to the root agent. Claude Code's built-in tools never reach DSH and are not covered.
// Subagents' own tool calls are never rewritten or denied.

import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_STRICT_TOOLS,
  childSelection,
  Registry,
  copyEfforts,
  delegationNote,
  depthOf,
  filterRoutes,
  isSafeEffort,
  parseRoutes,
  replacedNote,
  rewriteArgs,
  routeLabel,
  sameRoute,
} from './core.js'
import { mountRpcChannel } from './rpc-channel.js'

export const name = 'dsh-delegation-mode'
export const inject = []

const CHANNEL = '/dsh-delegation-mode'

/** Session ids as DSH writes them; anything else is refused before it becomes a state key. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/

const Route = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
  reasoningEffort: z.string().min(1).description('Reasoning effort id the subagents run at on this model. Leave out for the model\'s default.'),
})

/** How long a model's effort list is cached, and how long a lookup may take. */
const EFFORT_CACHE_MS = 60_000
const EFFORT_LOOKUP_MS = 5_000

export const Config = z.object({
  defaultEnabled: z.boolean().default(false).description('Delegate chip state for a session nobody has toggled yet.'),
  defaultModels: z.array(Route).default([]).description('Models selected by default. A session uses only the ones its subagent model policy allows. Empty: the first allowed model is selected when the chip is turned on.'),
  defaultStrict: z.boolean().default(false).description('Strict mode for a session nobody has toggled yet.'),
  toolNames: z.array(z.string()).default(['subagent']).description('Delegation tools whose calls get a selected provider/model.'),
  strictTools: z.array(z.string()).default([...DEFAULT_STRICT_TOOLS]).description('Tools denied to the root agent in strict mode.'),
  noteText: z.string().default('').description('Replaces the delegation note. {models} and {tool} are filled in.'),
})

/** Same key and version as dsh-tool-subagent's projection, so the registry shares one cell. */
const POLICY_PROJECTION = {
  key: 'subagentModelSelectionPolicy',
  stateVersion: 1,
  stateSchema: { parse: (value) => value },
  init: () => null,
  apply: (policy, event) => {
    if (policy !== null || event?.type !== 'subagent/model-selection-policy') return policy
    const routes = filterRoutes(event.data?.allowedModels)
    return routes.length > 0 ? routes : policy
  },
}

const ok = (value) => ({ ok: true, value })
const fail = (message) => ({ ok: false, error: { code: 'internal', message, details: {} } })

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} config
 */
export function apply(ctx, config = {}) {
  const toolNames = new Set(config.toolNames ?? ['subagent'])
  const strictTools = new Set(config.strictTools ?? DEFAULT_STRICT_TOOLS)
  const defaultModels = filterRoutes(config.defaultModels)
  if (Array.isArray(config.defaultModels) && defaultModels.length !== config.defaultModels.length) {
    ctx.logger?.warn?.(`${name}: ignored defaultModels entries that are duplicates or have ids that are not allowed`)
  }
  const primaryTool = [...toolNames][0] ?? 'subagent'
  /** @type {Record<string, string>} */
  const defaultEfforts = {}
  for (const entry of Array.isArray(config.defaultModels) ? config.defaultModels : []) {
    if (entry?.reasoningEffort === undefined) continue
    if (!isSafeEffort(entry.reasoningEffort)) {
      ctx.logger?.warn?.(`${name}: ignored a defaultModels reasoningEffort that is not a valid id`)
      continue
    }
    const route = filterRoutes([entry])[0]
    if (route !== undefined) defaultEfforts[routeLabel(route)] = entry.reasoningEffort
  }
  const registry = new Registry({
    enabled: config.defaultEnabled === true,
    models: defaultModels,
    strict: config.defaultStrict === true,
    efforts: defaultEfforts,
  })

  /** @type {any} */ let sessions
  /** @type {any} */ let policyHandle
  /** @type {any} */ let selectionSettings

  ctx.inject(['sessions'], (scope) => {
    sessions = scope.sessions
    scope.effect(() => () => { sessions = undefined }, `${name}: sessions`)
  })

  // dsh-tool-subagent's settings owner: what a fresh chat records as its policy when it starts.
  ctx.inject(['subagentModelSelection'], (scope) => {
    selectionSettings = scope.subagentModelSelection
    scope.effect(() => () => { selectionSettings = undefined }, `${name}: model selection settings`)
  })

  /** @type {any} */ let llm
  ctx.inject(['llm'], (scope) => {
    llm = scope.llm
    scope.effect(() => () => { llm = undefined; effortCache.clear() }, `${name}: llm`)
  })

  /**
   * route label -> { at, value }: the efforts a model accepts, from the adapter that owns it.
   * `value` is null when the model takes no effort or cannot be looked up.
   * @type {Map<string, { at: number, value: { efforts: { id: string, name: string }[], defaultEffort?: string } | null }>}
   */
  const effortCache = new Map()

  /** The efforts one route accepts, or null. Cached; a slow or failing lookup gives null. */
  async function effortInfo(route) {
    const label = routeLabel(route)
    const hit = effortCache.get(label)
    if (hit !== undefined && Date.now() - hit.at < EFFORT_CACHE_MS) return hit.value
    let value = null
    if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
      let timer
      try {
        const info = await Promise.race([
          llm.resolveModelInfo(route.provider, route.model),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), EFFORT_LOOKUP_MS) }),
        ])
        const efforts = Array.isArray(info?.reasoning?.efforts)
          ? info.reasoning.efforts
            .filter((e) => isSafeEffort(e?.id))
            .map((e) => ({ id: e.id, name: typeof e.name === 'string' && e.name !== '' ? e.name : e.id }))
          : []
        const defaultEffort = isSafeEffort(info?.reasoning?.defaultEffort) ? info.reasoning.defaultEffort : undefined
        value = efforts.length > 0 ? { efforts, ...(defaultEffort !== undefined ? { defaultEffort } : {}) } : null
      } catch {
        value = null
      } finally {
        clearTimeout(timer)
      }
    }
    effortCache.set(label, { at: Date.now(), value })
    return value
  }

  /** A status value plus `effortChoices`: route label -> the efforts that model accepts. */
  async function withEffortChoices(state) {
    const entries = await Promise.all(state.available.map(async (r) => [routeLabel(r), await effortInfo(r)]))
    return { ...state, effortChoices: Object.fromEntries(entries.filter(([, v]) => v !== null)) }
  }

  /** The routes the next fresh chat will record, or undefined when selection is off or unknown. */
  function upcomingPolicy() {
    try {
      const current = selectionSettings?.current?.()
      if (current?.enabled !== true) return undefined
      const routes = filterRoutes(current.allowedModels)
      return routes.length > 0 ? routes : undefined
    } catch {
      return undefined
    }
  }

  ctx.inject(['sessionProjections'], (scope) => {
    let disposed = false
    scope.sessionProjections.register(POLICY_PROJECTION).then(
      (handle) => {
        if (disposed) void handle.dispose()
        else policyHandle = handle
      },
      (error) => ctx.logger?.warn?.(`${name}: cannot read subagent model policy: ${error?.message ?? error}`),
    )
    scope.effect(() => () => {
      disposed = true
      const handle = policyHandle
      policyHandle = undefined
      if (handle !== undefined) void handle.dispose()
    }, `${name}: policy projection`)
  })

  /** The session's recorded subagent routes, or undefined when none can be read. */
  function policyOf(session) {
    try {
      if (session === undefined || policyHandle === undefined) return undefined
      const routes = filterRoutes(policyHandle.stateOf(session))
      return routes.length > 0 ? routes : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The models a session may delegate to, where the list comes from, and why it is empty.
   *
   * DSH records a chat's policy once, when its first agent starts, and only for a fresh top-level
   * chat while subagent model selection is on. Without a recorded policy it lets a child run only
   * on the parent's own route, so there is nothing to offer.
   *
   * - `session`: the recorded policy.
   * - `pending`: the host does not know the chat yet (not started); it will record the current
   *   settings, so those are offered. The hooks only ever see started chats, so they never use this.
   * - `none`, with `reason`: `disabled` (selection is off), `seeded` (continued or forked from
   *   another chat), `started-before` (started before selection was on, or imported),
   *   `unknown` (the settings cannot be read).
   */
  function available(sessionId) {
    let session
    try { session = sessions?.get?.(sessionId) } catch { session = undefined }
    const policy = policyOf(session)
    if (policy !== undefined) return { source: 'session', models: policy }
    const upcoming = upcomingPolicy()
    if (session === undefined && upcoming !== undefined) return { source: 'pending', models: upcoming }
    let reason
    if (selectionSettings === undefined) reason = 'unknown'
    else if (upcoming === undefined) reason = 'disabled'
    else if (session?.header?.isSeeded === true) reason = 'seeded'
    else reason = 'started-before'
    return { source: 'none', models: [], reason }
  }

  /**
   * The session's state with its selection reconciled with the policy: `models` keeps only allowed
   * routes, in selection order; `stale` lists stored ones the policy does not allow (from
   * `defaultModels`, or a policy that changed). Only `models` is ever used.
   *
   * @param {string} sessionId
   * @param {{ running?: boolean }} [options] - `running: true` for the hooks: the chat is live, so
   *   only a recorded policy counts, never the `pending` settings.
   */
  function effective(sessionId, { running = false } = {}) {
    const state = registry.get(sessionId)
    const found = available(sessionId)
    const { source, models: allowed, reason } = running && found.source === 'pending'
      ? { source: 'none', models: [], reason: 'started-before' }
      : found
    const isAllowed = (m) => allowed.some((a) => sameRoute(a, m))
    const allowedLabels = new Set(allowed.map(routeLabel))
    return {
      ...state,
      efforts: Object.fromEntries(Object.entries(state.efforts).filter(([label]) => allowedLabels.has(label))),
      models: state.models.filter(isAllowed),
      stale: state.models.filter((m) => !isAllowed(m)),
      available: allowed,
      source,
      ...(reason !== undefined ? { reason } : {}),
    }
  }

  // ---- RPC -----------------------------------------------------------------------------------

  const handler = async (endpoint, payload) => {
    try {
      const sessionId = payload?.sessionId
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return fail(`${endpoint} requires a valid sessionId`)
      switch (endpoint) {
        case 'status':
        case 'listModels':
          return ok(await withEffortChoices(effective(sessionId)))
        case 'setEnabled': {
          if (typeof payload.enabled !== 'boolean') return fail('setEnabled requires enabled:boolean')
          const patch = { enabled: payload.enabled }
          const current = effective(sessionId)
          if (payload.enabled && current.models.length === 0) {
            // Nothing usable is selected (empty, or only routes the policy does not allow): start
            // from the first allowed model, which also drops the unusable ones.
            const first = current.available[0]
            if (first !== undefined) patch.models = [first]
          }
          registry.update(sessionId, patch)
          return ok(await withEffortChoices(effective(sessionId)))
        }
        case 'setModels': {
          const models = parseRoutes(payload.models)
          const current = effective(sessionId)
          const isAllowed = (m) => current.available.some((a) => sameRoute(a, m))
          // A stored route the policy no longer allows may come back from the client: drop it.
          // A new route outside the policy is refused.
          const added = models.filter((m) => !isAllowed(m) && !current.stale.some((s) => sameRoute(s, m)))
          if (added.length > 0) {
            const allowedText = current.available.length > 0
              ? `Allowed: ${current.available.map(routeLabel).join(', ')}`
              : 'This chat has no subagent model list, so no model can be selected.'
            return fail(`not allowed for this session: ${added.map(routeLabel).join(', ')}. ${allowedText}`)
          }
          registry.update(sessionId, { models: models.filter(isAllowed) })
          return ok(await withEffortChoices(effective(sessionId)))
        }
        case 'adoptPolicy': {
          // Give an existing chat the current allowed models. DSH only records them when a fresh
          // chat starts; the projection keeps the first policy event, whenever it comes, so this
          // is permanent for the chat. Subagents started afterwards inherit it.
          let session
          try { session = sessions?.get?.(sessionId) } catch { session = undefined }
          if (session === undefined) return fail('This chat is not loaded. Open it and try again.')
          if (session.header?.origin === 'subagent' || depthOf({ session }) > 0) {
            return fail('A subagent chat takes its model list from its parent.')
          }
          if (policyOf(session) !== undefined) return ok(await withEffortChoices(effective(sessionId)))
          const upcoming = upcomingPolicy()
          if (upcoming === undefined) return fail('Subagent model selection is off, so there is no list to add.')
          session.append('subagent/model-selection-policy', { allowedModels: upcoming.map((r) => ({ ...r })) })
          return ok(await withEffortChoices(effective(sessionId)))
        }
        case 'setEffort': {
          // payload: { provider, model, effort } with effort an id the model accepts, or null for
          // the model's default.
          const [route] = parseRoutes([{ provider: payload.provider, model: payload.model }])
          const current = effective(sessionId)
          if (!current.available.some((a) => sameRoute(a, route))) {
            return fail(`not allowed for this session: ${routeLabel(route)}`)
          }
          const efforts = copyEfforts(registry.get(sessionId).efforts)
          if (payload.effort === null) {
            delete efforts[routeLabel(route)]
          } else {
            if (!isSafeEffort(payload.effort)) return fail('setEffort requires effort: an effort id, or null')
            const info = await effortInfo(route)
            if (info === null || !info.efforts.some((e) => e.id === payload.effort)) {
              const accepted = info === null ? 'it takes no reasoning effort' : `it accepts ${info.efforts.map((e) => e.id).join(', ')}`
              return fail(`${routeLabel(route)} does not accept reasoning effort "${payload.effort}": ${accepted}`)
            }
            efforts[routeLabel(route)] = payload.effort
          }
          registry.update(sessionId, { efforts })
          return ok(await withEffortChoices(effective(sessionId)))
        }
        case 'setStrict': {
          if (typeof payload.strict !== 'boolean') return fail('setStrict requires strict:boolean')
          registry.update(sessionId, { strict: payload.strict })
          return ok(await withEffortChoices(effective(sessionId)))
        }
        default:
          return fail(`unknown endpoint ${endpoint}`)
      }
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error))
    }
  }
  mountRpcChannel(ctx, CHANNEL, handler)

  // ---- Note to the root agent ----------------------------------------------------------------

  ctx.inject(['systemPrompt'], (scope) => {
    const sp = scope.systemPrompt
    const base = typeof sp.getContextOrder === 'function' ? sp.getContextOrder('SUBAGENT_DELEGATION') : 120
    scope.effect(() => sp.context({
      name: 'dsh-delegation-mode',
      order: base + 1,
      required: true,
      interpolate: false,
      text: (context) => {
        const agent = context?.agent
        if (agent === undefined || depthOf(agent) > 0) return ''
        return delegationNote(effective(String(agent.id), { running: true }), {
          toolName: primaryTool,
          override: config.noteText,
          strictTools: [...strictTools],
        })
      },
    }), `${name}: delegation note`)
  })

  // ---- Rewrite subagent calls ----------------------------------------------------------------

  /** agent id + callId -> note for the result, set when the plugin overrode a route the model chose. */
  const pendingNotes = new Map()
  const noteKey = (exec) => `${String(exec.agent?.id)}\u0000${String(exec.callId)}`

  // Prepended so it runs before dsh-subagent-concurrency-limit's lane listener, which reads
  // `exec.arguments.provider` and is registered without prepend.
  ctx.on('tools/execute', async (exec, next) => {
    if (!toolNames.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    const state = effective(String(exec.agent.id), { running: true })
    if (!state.enabled || state.models.length === 0) return next()
    const out = rewriteArgs(exec.arguments, state.models, state.efforts)
    if (!out.changed) return next()
    // The arguments object is deep-frozen; the execution object is not, so replace it.
    exec.arguments = Object.freeze(out.args)
    if (out.replaced === undefined) return next()
    const key = noteKey(exec)
    pendingNotes.set(key, replacedNote(out.replaced, state.models[0], state.models))
    try {
      return await next()
    } catch (error) {
      // No post-execute follows a throw, so do not leave the note for a later call.
      pendingNotes.delete(key)
      throw error
    }
  }, { prepend: true })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const key = noteKey(exec)
    const note = pendingNotes.get(key)
    if (note === undefined) return next()
    pendingNotes.delete(key)
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const content = decision.content ?? result.content ?? []
    return { ...decision, content: [...content, { type: 'text', text: note }] }
  })

  // ---- Children started by any tool ----------------------------------------------------------

  /** Max parent links followed to find a child's top-level chat. */
  const MAX_DEPTH = 64

  /** Id of the top-level chat a child session belongs to, or undefined when a link is missing. */
  function rootIdOf(session) {
    let current = session
    let id
    for (let i = 0; i < MAX_DEPTH; i++) {
      const parent = current?.header?.parentSession
      if (current?.header?.origin !== 'subagent' || typeof parent !== 'string') return id
      id = parent
      try { current = sessions?.get?.(parent) } catch { current = undefined }
      if (current === undefined) return undefined
    }
    return undefined
  }

  // `checkup`, `workflow` and other tools start agents without going through `subagent`, so their
  // calls are never rewritten. DSH announces every new agent here, after its setup and before its
  // first prompt, so a selection recorded now applies from the child's first step. Same event as
  // the composer's model switch.
  ctx.on('agent/created', async ({ agent, source }) => {
    if (source !== 'startup' || agent === undefined || depthOf(agent) === 0) return
    // A fork (`subagent_fork`) starts with a copy of its parent's conversation. Moving that to
    // another model or provider risks its context window and the provider-specific parts of the
    // history, so it keeps the parent's model.
    if (agent.session?.header?.isSeeded === true) return
    const rootId = rootIdOf(agent.session)
    if (rootId === undefined) return
    const state = effective(rootId, { running: true })
    if (!state.enabled || state.models.length === 0) return
    try {
      const next = childSelection(agent.model?.current?.(), state.models, state.efforts)
      if (next !== undefined) agent.model.select(next)
    } catch (error) {
      // A throw here would fail the child's creation; leave it on its own model instead.
      ctx.logger?.warn?.(`${name}: could not switch child ${String(agent.id)} to the selected model: ${error?.message ?? error}`)
    }
  })

  // ---- Strict mode ---------------------------------------------------------------------------

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!strictTools.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    const state = effective(String(exec.agent.id), { running: true })
    if (!state.enabled || !state.strict) return next()
    return {
      kind: 'deny',
      reason: `Delegation mode (strict) is on: \`${exec.name}\` is not available to you in this session. `
        + `Delegate this change with \`${primaryTool}\`${state.models.length > 0 ? ` (models: ${state.models.map(routeLabel).join(', ')})` : ''}.`,
    }
  }, { prepend: true })
}
