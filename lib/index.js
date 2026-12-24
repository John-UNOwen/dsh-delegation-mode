// Host half of dsh-delegation-mode.
//
// Per root session, when the composer's Delegate chip is on:
// - a runtime-context note tells the root agent to delegate and which models it may use;
// - `subagent` calls get a selected `provider`/`model` (tools/execute, before the concurrency
//   limiter reads the provider);
// - the models offered are the current `allowedModels` settings, in old chats too. DSH checks a named
//   model against the list the chat saved when it started, so for a model missing from that list the
//   child is started without a name and switched when it is created. The same goes for a `subagent`
//   tool configured without model arguments;
// - any other child agent in the chat's tree (started by `checkup`, `workflow` or any other tool)
//   is switched to the first selected model when it is created (agent/created), unless it already
//   runs on a selected one;
// - in strict mode, the tools in `strictTools` (DSH's file-writing and shell tools) are denied to
//   the root agent. `run_code` stays callable: in the ptc preset it is the only direct tool, so
//   denying it blocks delegation. Claude's built-in tools never reach DSH and are not covered.
// Subagents' own tool calls are never rewritten or denied.

import { AsyncLocalStorage } from 'node:async_hooks'
import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_STRICT_TOOLS,
  childSelection,
  Registry,
  copyEfforts,
  delegationNote,
  depthOf,
  displayRoute,
  displayText,
  filterRoutes,
  isRoute,
  isEffortId,
  parseRoutes,
  replacedNote,
  rewriteArgs,
  routeKey,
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
  reasoningEffort: z.string().min(1).description('Reasoning effort id the subagents run at on this model. One the model does not report is dropped with a warning. Leave out for the model\'s default.'),
})

/**
 * How long a model's effort list is cached, how soon a failed read is retried, the lookup limit, and
 * how long a call or status answer waits for a read before it goes on with the last known list.
 */
const EFFORT_CACHE_MS = 60_000
const EFFORT_RETRY_MS = 5_000
const EFFORT_LOOKUP_MS = 5_000
const EFFORT_WAIT_MS = 250

export const Config = z.object({
  defaultEnabled: z.boolean().default(false).description('Delegate chip state for a session nobody has toggled yet.'),
  defaultModels: z.array(Route).default([]).description('Models selected by default. Only the ones in the current allowedModels are used. If none is usable, the first allowed model is used, unless every model was unticked for the chat.'),
  defaultStrict: z.boolean().default(false).description('Strict mode for a session nobody has toggled yet.'),
  toolNames: z.array(z.string()).default(['subagent']).description('Delegation tools whose calls get a selected provider/model.'),
  strictTools: z.array(z.string()).default([...DEFAULT_STRICT_TOOLS]).description('Tools denied to the root agent in strict mode.'),
  noteText: z.string().default('').description('Replaces the delegation note. {models} and {tool} are filled in.'),
})

/**
 * The plugin's own key. DSH's `subagentModelSelectionPolicy` is shared with dsh-tool-subagent and
 * reuses the first registration's apply, so a second definition there could take over DSH's
 * authorization. Both projections fold the same event.
 */
const POLICY_PROJECTION = {
  key: 'dsh-delegation-mode/policy',
  stateVersion: 1,
  // Persisted state comes back from the projection cache, so reject what the fold cannot produce.
  stateSchema: {
    parse(value) {
      if (value === null) return null
      if (!Array.isArray(value) || value.length === 0) throw new Error('policy state must be null or a non-empty route array')
      return value.map((route, i) => {
        if (!isRoute(route)) throw new Error(`policy state route ${i} needs non-empty provider and model strings`)
        return { provider: route.provider, model: route.model }
      })
    },
  },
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
    ctx.logger?.warn?.(`${name}: ignored defaultModels entries that are duplicates or malformed`)
  }
  const primaryTool = [...toolNames][0] ?? 'subagent'
  /** @type {Record<string, string>} */
  const defaultEfforts = {}
  for (const entry of Array.isArray(config.defaultModels) ? config.defaultModels : []) {
    if (entry?.reasoningEffort === undefined) continue
    if (!isEffortId(entry.reasoningEffort)) {
      ctx.logger?.warn?.(`${name}: ignored a defaultModels reasoningEffort that is not a valid id`)
      continue
    }
    const route = filterRoutes([entry])[0]
    if (route !== undefined) defaultEfforts[routeKey(route)] = entry.reasoningEffort
  }
  /** route key -> the configured route, so its effort can be checked against the model. */
  const defaultRoutes = new Map(defaultModels.map((route) => [routeKey(route), route]))
  const registry = new Registry({
    enabled: config.defaultEnabled === true,
    models: defaultModels,
    strict: config.defaultStrict === true,
    efforts: defaultEfforts,
  }, {
    // Ids come from RPC callers, so the registry is capped and reports the first eviction.
    warn: (message) => ctx.logger?.warn?.(`${name}: ${message}`),
  })

  /** @type {any} */ let sessions
  /** @type {any} */ let policyHandle
  /** @type {any} */ let selectionSettings
  /** @type {any} */ let tools
  /** Whether the settings service was already reported as unreadable. */
  let warnedSettings = false

  ctx.inject(['sessions'], (scope) => {
    sessions = scope.sessions
    scope.effect(() => () => { sessions = undefined }, `${name}: sessions`)
  })

  ctx.inject(['tools'], (scope) => {
    tools = scope.tools
    scope.effect(() => () => { tools = undefined }, `${name}: tools`)
  })

  // dsh-tool-subagent's settings owner: the user's current `allowedModels`. Its `current()` is
  // `private` in DSH's TypeScript, and there is no public way to read the live list, so a DSH update
  // may remove it. {@link currentSettings} reports that instead of showing an empty list.
  ctx.inject(['subagentModelSelection'], (scope) => {
    selectionSettings = scope.subagentModelSelection
    scope.effect(() => () => { selectionSettings = undefined }, `${name}: model selection settings`)
  })

  /**
   * route key -> { at, ok, value }: the efforts a model accepts, from the adapter that owns it.
   * `value` is `{ efforts: [] }` when the model takes no effort. When a read fails, `ok` is false and
   * `value` is the last list read, or undefined when there is none; the read is retried sooner.
   * @type {Map<string, { at: number, ok: boolean, value: { efforts: { id: string, name: string }[], defaultEffort?: string } | undefined }>}
   */
  const effortCache = new Map()
  /** route key -> the read in flight, so everyone who needs the list shares one lookup. */
  const effortReads = new Map()
  /** `routeKey\0effort` pairs already reported, so a retried read does not warn again. */
  const warnedEfforts = new Set()

  /** @type {any} */ let llm
  ctx.inject(['llm'], (scope) => {
    llm = scope.llm
    scope.effect(() => () => {
      llm = undefined
      effortCache.clear()
      effortReads.clear()
    }, `${name}: llm`)
    void Promise.all(defaultEffortChecks())
  })

  /**
   * The efforts one route accepts: the cached list, else a new read. After a failed read, the last
   * list read, or undefined when there is none.
   */
  function effortInfo(route) {
    const key = routeKey(route)
    const hit = effortCache.get(key)
    if (hit !== undefined && Date.now() - hit.at < (hit.ok ? EFFORT_CACHE_MS : EFFORT_RETRY_MS)) return Promise.resolve(hit.value)
    let read = effortReads.get(key)
    if (read === undefined) {
      read = readEfforts(route).finally(() => { if (effortReads.get(key) === read) effortReads.delete(key) })
      effortReads.set(key, read)
    }
    return read
  }

  /** Ask the adapter for one route's efforts and cache the answer. Never rejects. */
  async function readEfforts(route) {
    const key = routeKey(route)
    const owner = llm
    let value
    if (typeof owner?.resolveModelInfo === 'function') {
      let timer
      try {
        const info = await Promise.race([
          owner.resolveModelInfo(route.provider, route.model),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), EFFORT_LOOKUP_MS) }),
        ])
        const efforts = Array.isArray(info?.reasoning?.efforts)
          ? info.reasoning.efforts
            .filter((e) => isEffortId(e?.id))
            .map((e) => ({ id: e.id, name: typeof e.name === 'string' && e.name !== '' ? e.name : e.id }))
          : []
        const defaultEffort = isEffortId(info?.reasoning?.defaultEffort) ? info.reasoning.defaultEffort : undefined
        value = { efforts, ...(efforts.length > 0 && defaultEffort !== undefined ? { defaultEffort } : {}) }
      } catch {
        value = undefined
      } finally {
        clearTimeout(timer)
      }
    }
    // The llm service was replaced meanwhile, so this answer is about the old one.
    if (owner !== llm) return undefined
    const ok = value !== undefined
    if (!ok) value = effortCache.get(key)?.value
    effortCache.set(key, { at: Date.now(), ok, value })
    return value
  }

  /** Wait for effort reads, but only briefly: a slow one finishes in the background. */
  async function waitForEfforts(reads) {
    let timer
    await Promise.race([
      Promise.all(reads),
      new Promise((resolve) => { timer = setTimeout(resolve, EFFORT_WAIT_MS) }),
    ])
    clearTimeout(timer)
  }

  /**
   * Whether a stored effort may be sent, by the last list read for the model. With no list yet, an
   * effort picked in the menu passes (it was checked when picked) and a configured one does not.
   */
  function effortUsable(key, effort) {
    const known = effortCache.get(key)?.value
    if (known === undefined) return defaultEfforts[key] !== effort
    return known.efforts.some((entry) => entry.id === effort)
  }

  /** Whether an adapter is registered for the route. A missing one is retried, not reported. */
  function providerReady(route) {
    if (llm === undefined) return false
    if (typeof llm.listProviders !== 'function') return true
    try {
      return llm.listProviders().some((entry) => entry?.id === route.provider)
    } catch {
      return true
    }
  }

  /** Read one configured effort's list and warn once when the effort cannot be used. */
  async function checkDefaultEffort(key, route, effort) {
    if (!providerReady(route)) return
    const efforts = (await effortInfo(route))?.efforts
    if (efforts?.some((entry) => entry.id === effort)) return
    const pair = `${key}\u0000${effort}`
    if (warnedEfforts.has(pair)) return
    warnedEfforts.add(pair)
    const reported = efforts === undefined
      ? 'its reasoning efforts could not be read right now'
      : efforts.length === 0
        ? 'it takes no reasoning effort'
        : `it accepts ${efforts.map((entry) => displayText(entry.id)).join(', ')}`
    ctx.logger?.warn?.(`${name}: ignored defaultModels reasoningEffort "${displayText(effort)}" for ${displayRoute(route)}: ${reported}`)
  }

  /** Check every configured default effort. Cheap while the lists are cached. */
  function defaultEffortChecks() {
    return [...defaultRoutes]
      .filter(([key]) => defaultEfforts[key] !== undefined)
      .map(([key, route]) => checkDefaultEffort(key, route, defaultEfforts[key]))
  }

  /** Refresh the lists behind the efforts a session's selected models would be sent. */
  function refreshEfforts(sessionId) {
    const { efforts } = registry.get(sessionId)
    const reads = effective(sessionId).models.filter((r) => efforts[routeKey(r)] !== undefined).map(effortInfo)
    return waitForEfforts([...defaultEffortChecks(), ...reads])
  }

  /**
   * The state sent to the chip, plus `effortChoices`: route key -> the efforts that model accepts.
   * Only selected models and ones with an effort set are looked up: a lookup may be a provider call,
   * and the menu shows a picker beside selected models only. `effortsPending` is true while one is
   * still running, so the chip knows to ask again.
   */
  async function statusOf(sessionId) {
    const before = effective(sessionId)
    const { efforts } = registry.get(sessionId)
    const selected = new Set(before.models.map(routeKey))
    const routes = before.available.filter((r) => selected.has(routeKey(r)) || efforts[routeKey(r)] !== undefined)
    await waitForEfforts([...defaultEffortChecks(), ...routes.map(effortInfo)])
    const state = effective(sessionId)
    const entries = state.available.map((r) => [routeKey(r), effortCache.get(routeKey(r))?.value])
    return {
      ...state,
      effortChoices: Object.fromEntries(entries.filter(([, v]) => v !== undefined && v.efforts.length > 0)),
      effortsPending: routes.some((r) => effortReads.has(routeKey(r))),
    }
  }

  /**
   * The user's current `allowedModels`, or undefined when selection is off, there is no settings
   * service, or this DSH's service cannot be read (warned once). Empty when selection is on without a usable list: DSH's `current()` throws for that, and
   * it must not count as off, which would bring back the list an old chat saved.
   */
  function currentSettings() {
    if (selectionSettings === undefined) return undefined
    if (!settingsReadable()) {
      if (!warnedSettings) ctx.logger?.warn?.(`${name}: this DSH version has no subagentModelSelection.current(), so the current allowedModels cannot be read. Using the list each chat saved.`)
      warnedSettings = true
      return undefined
    }
    try {
      const current = selectionSettings.current()
      return current?.enabled === true ? filterRoutes(current.allowedModels) : undefined
    } catch {
      return []
    }
  }

  /** Whether the settings service still has the method this plugin reads. */
  function settingsReadable() {
    return typeof selectionSettings?.current === 'function'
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
   * - `settings`: the current `allowedModels`, for every chat. DSH itself keeps using the list a chat
   *   saved when it started; {@link savedListAllows} tells the two apart when a child is started.
   *   With an empty list, `reason` is `empty`.
   * - `session`: the chat's saved list, when selection is off or there is no settings service. DSH
   *   still honours it then.
   * - `none`, with `reason`: `disabled` (selection is off), `unknown` (no settings service) or
   *   `unsupported` (this DSH's settings service cannot be read).
   */
  function available(session) {
    const current = currentSettings()
    if (current !== undefined) return { source: 'settings', models: current, ...(current.length === 0 ? { reason: 'empty' } : {}) }
    const saved = policyOf(session)
    if (saved !== undefined) return { source: 'session', models: saved }
    const reason = selectionSettings === undefined ? 'unknown' : settingsReadable() ? 'disabled' : 'unsupported'
    return { source: 'none', models: [], reason }
  }

  /** The live session for an id, or undefined. */
  function sessionOf(sessionId) {
    try { return sessions?.get?.(sessionId) } catch { return undefined }
  }

  /**
   * Whether DSH accepts a `subagent` call from this chat that names the route. A chat with no saved
   * list may only name its own model, which needs no name, so that counts as no.
   */
  function savedListAllows(session, route) {
    return policyOf(session)?.some((saved) => sameRoute(saved, route)) === true
  }

  /**
   * The session's state with its selection reconciled with the allowed models: `models` keeps only
   * allowed routes, in selection order; `stale` lists stored ones that are not allowed (from
   * `defaultModels`, or removed from the settings). Only `models` is ever used. `unsaved` is true
   * when DSH's saved list for a live chat lacks one of them; `hasSaved` says whether it has a list.
   *
   * @param {string} sessionId
   */
  function effective(sessionId) {
    const state = registry.get(sessionId)
    const session = sessionOf(sessionId)
    const { source, models: allowed, reason } = available(session)
    const allowedKeys = new Set(allowed.map(routeKey))
    const isAllowed = (m) => allowedKeys.has(routeKey(m))
    // Read once: this runs on every tool call, and the saved list can be long.
    const saved = policyOf(session)
    const savedKeys = new Set((saved ?? []).map(routeKey))
    const chosen = state.models.filter(isAllowed)
    // With nothing usable selected, the first allowed model is used: nobody picked models yet, or
    // the picked ones were all removed from the settings. Only a list the user emptied (every model
    // unticked) stays empty, since subagents then run on the chat's own model.
    const emptied = state.models.length === 0 && registry.hasExplicitModels(sessionId)
    const models = chosen.length > 0 || !state.enabled || allowed.length === 0 || emptied
      ? chosen
      : [allowed[0]]
    return {
      ...state,
      efforts: Object.fromEntries(Object.entries(state.efforts)
        .filter(([key, effort]) => allowedKeys.has(key) && effortUsable(key, effort))),
      models,
      stale: state.models.filter((m) => !isAllowed(m)),
      available: allowed,
      source,
      unsaved: session !== undefined && models.some((m) => !savedKeys.has(routeKey(m))),
      hasSaved: saved !== undefined,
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
          return ok(await statusOf(sessionId))
        case 'setEnabled': {
          if (typeof payload.enabled !== 'boolean') return fail('setEnabled requires enabled:boolean')
          registry.update(sessionId, { enabled: payload.enabled })
          return ok(await statusOf(sessionId))
        }
        case 'setModels': {
          const models = parseRoutes(payload.models)
          const current = effective(sessionId)
          const allowedKeys = new Set(current.available.map(routeKey))
          const staleKeys = new Set(current.stale.map(routeKey))
          const isAllowed = (m) => allowedKeys.has(routeKey(m))
          // A stored route that is no longer allowed may come back from the client: drop it.
          // A new route that is not allowed is refused.
          const added = models.filter((m) => !isAllowed(m) && !staleKeys.has(routeKey(m)))
          if (added.length > 0) {
            const allowedText = current.available.length > 0
              ? `Allowed: ${current.available.map(displayRoute).join(', ')}`
              : current.reason === 'empty'
                ? 'allowedModels has no usable model, so none can be selected.'
                : 'Subagent model selection is off, so no model can be selected.'
            return fail(`not in allowedModels: ${added.map(displayRoute).join(', ')}. ${allowedText}`)
          }
          registry.setModels(sessionId, models.filter(isAllowed))
          return ok(await statusOf(sessionId))
        }
        case 'dropStale': {
          // payload: { provider, model }, one ignored model. One that is allowed again is kept.
          const [route] = parseRoutes([{ provider: payload.provider, model: payload.model }])
          registry.dropModels(sessionId, effective(sessionId).stale.filter((s) => sameRoute(s, route)))
          return ok(await statusOf(sessionId))
        }
        case 'setEffort': {
          // payload: { provider, model, effort } with effort an id the model accepts, or null for
          // the model's default.
          const [route] = parseRoutes([{ provider: payload.provider, model: payload.model }])
          const current = effective(sessionId)
          if (!current.available.some((a) => sameRoute(a, route))) {
            return fail(`not in allowedModels: ${displayRoute(route)}`)
          }
          if (payload.effort !== null) {
            if (!isEffortId(payload.effort)) return fail('setEffort requires effort: an effort id, or null')
            const info = await effortInfo(route)
            if (info === undefined) {
              return fail(`could not read the reasoning efforts for ${displayRoute(route)} right now, so "${displayText(payload.effort)}" was not set. Try again.`)
            }
            if (!info.efforts.some((e) => e.id === payload.effort)) {
              const accepted = info.efforts.length === 0 ? 'it takes no reasoning effort' : `it accepts ${info.efforts.map((e) => displayText(e.id)).join(', ')}`
              return fail(`${displayRoute(route)} does not accept reasoning effort "${displayText(payload.effort)}": ${accepted}`)
            }
          }
          // The lookup above can take seconds, so another call may set another model's effort
          // meanwhile. Read the map now and change only this route, not the map read before.
          const efforts = copyEfforts(registry.get(sessionId).efforts)
          if (payload.effort === null) delete efforts[routeKey(route)]
          else efforts[routeKey(route)] = payload.effort
          registry.update(sessionId, { efforts })
          return ok(await statusOf(sessionId))
        }
        case 'setStrict': {
          if (typeof payload.strict !== 'boolean') return fail('setStrict requires strict:boolean')
          registry.update(sessionId, { strict: payload.strict })
          return ok(await statusOf(sessionId))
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
        return delegationNote(effective(String(agent.id)), {
          toolName: primaryTool,
          override: config.noteText,
          strictTools: [...strictTools],
          takesModel: takesModel(primaryTool, agent),
        })
      },
    }), `${name}: delegation note`)
  })

  // ---- Rewrite subagent calls ----------------------------------------------------------------

  /**
   * One note per agent id, call id and tool name. DSH can finish a call without
   * `tools/post-execute` (a `final-result` in its pipeline skips it), so notes can be left behind.
   * The cap bounds them, and the tool name keeps a leftover off another tool's call id.
   */
  const pendingNotes = new Map()
  const MAX_PENDING_NOTES = 256
  const noteKey = (exec) => JSON.stringify([String(exec.agent?.id), String(exec.callId), String(exec.name)])

  /** Store one note under its execution key, dropping the oldest once the map is full. */
  function rememberNote(key, note) {
    pendingNotes.set(key, note)
    if (pendingNotes.size > MAX_PENDING_NOTES) pendingNotes.delete(pendingNotes.keys().next().value)
  }

  /**
   * Calls whose model this plugin settled. The concurrency limiter can hold a call for minutes after
   * that, so {@link startUnnamed} goes by this and not by the chip's state when the call resumes.
   * @type {WeakSet<object>}
   */
  const settledCalls = new WeakSet()

  // Prepended so it runs before dsh-subagent-concurrency-limit's lane listener, which reads
  // `exec.arguments.provider` and is registered without prepend.
  ctx.on('tools/execute', async (exec, next) => {
    if (!toolNames.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    let state = effective(String(exec.agent.id))
    if (!state.enabled || state.models.length === 0) return next()
    // A configured effort is only written into the call after the model's list has been read.
    await refreshEfforts(String(exec.agent.id))
    state = effective(String(exec.agent.id))
    if (!state.enabled || state.models.length === 0) return next()
    const out = rewriteArgs(exec.arguments, state.models, state.efforts)
    settledCalls.add(exec)
    if (!out.changed) return next()
    // The arguments object is deep-frozen; the execution object is not, so replace it.
    exec.arguments = Object.freeze(out.args)
    if (out.replaced === undefined) return next()
    const key = noteKey(exec)
    rememberNote(key, replacedNote(out.replaced, state.models[0], state.models))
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
    // The notes say what the subagent runs on. A failed call started none.
    if (result?.isError === true) return next()
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const content = decision.content ?? result.content ?? []
    return { ...decision, content: [...content, { type: 'text', text: note }] }
  })

  // ---- Models the chat's saved list lacks ----------------------------------------------------

  /**
   * The child a `subagent` call is about to create, when its model had to be left out of the call.
   * It follows the call's async context, so parallel calls each reach their own child. `used` is set
   * by the first child of `parentId`: the child's own turns run in the same context, and the agents
   * they start must not take it again.
   * @type {AsyncLocalStorage<{ parentId: string, selection: { provider: string, model: string, reasoningEffort?: string }, used: boolean }>}
   */
  const unnamedStart = new AsyncLocalStorage()

  /**
   * Whether a delegation tool takes `provider` and `model`. dsh-tool-subagent adds them only with
   * `modelSelection: true`, which DSH's web presets set and its base preset does not; without it a
   * call that names a model is refused. A tool that cannot be looked up counts as taking them.
   */
  function takesModel(toolName, agent, toolSet) {
    try {
      const parameters = tools?.get?.(toolName, agent, toolSet)?.parameters
      if (parameters === null || typeof parameters !== 'object') return true
      return Object.hasOwn(parameters.properties ?? parameters, 'provider')
    } catch {
      return true
    }
  }

  async function startUnnamed(exec, next) {
    if (!settledCalls.has(exec)) return next()
    const { provider, model, reasoning_effort: effort, ...rest } = exec.arguments ?? {}
    const route = { provider, model }
    if (!isRoute(route)) return next()
    if (!available(exec.agent.session).models.some((m) => sameRoute(m, route))) {
      throw new Error(`${displayRoute(route)} was removed from the allowed subagent models while this call waited, so no subagent was started. Call \`${exec.name}\` again to use a model that is still allowed.`)
    }
    if (savedListAllows(exec.agent.session, route) && takesModel(exec.name, exec.agent, exec.toolSet)) return next()
    const selection = { ...route, ...(isEffortId(effort) ? { reasoningEffort: effort } : {}) }
    // DSH validates a named route before it creates the child. This call names none, so do it here:
    // a missing provider or bad effort fails the call instead of the child's first step.
    if (typeof llm?.resolveCallConfig === 'function') await llm.resolveCallConfig({ ...selection }, exec.signal)
    const start = { parentId: String(exec.agent.id), selection, used: false }
    exec.arguments = Object.freeze(rest)
    const result = await unnamedStart.run(start, next)
    if (!start.used && result?.isError !== true) {
      const label = displayRoute(route)
      ctx.logger?.warn?.(`${name}: a subagent started without being switched to ${label}`)
      const key = noteKey(exec)
      const earlier = pendingNotes.get(key)
      const note = `[delegation mode] This subagent could not be switched to ${label}. It may be running on this chat's own model.`
      rememberNote(key, earlier === undefined ? note : `${earlier} ${note}`)
    }
    return result
  }

  // The limiter picks its lane from the provider in the call, so the name must still be there when
  // its listener runs. A dispatch copies the listener list when it starts, and `tools/pre-execute`
  // comes before that, so moving this one to the end there keeps it innermost whatever loads later.
  let moveInnermost = ctx.on('tools/execute', startUnnamed)
  ctx.on('tools/pre-execute', (exec, next) => {
    if (toolNames.has(exec.name)) {
      moveInnermost?.()
      moveInnermost = ctx.on('tools/execute', startUnnamed)
    }
    return next()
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
    const start = unnamedStart.getStore()
    if (start !== undefined && !start.used && start.parentId === agent.session?.header?.parentSession) {
      // Not caught: without the switch the child would run on the chat's own model, so a failure
      // has to fail the call.
      agent.model.select({ ...start.selection })
      start.used = true
      return
    }
    const rootId = rootIdOf(agent.session)
    if (rootId === undefined) return
    let state = effective(rootId)
    if (!state.enabled || state.models.length === 0) return
    await refreshEfforts(rootId)
    state = effective(rootId)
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
    const state = effective(String(exec.agent.id))
    if (!state.enabled || !state.strict) return next()
    return {
      kind: 'deny',
      reason: `Delegation mode (strict) is on: \`${exec.name}\` is not available to you in this session. `
        + `Delegate this change with \`${primaryTool}\`${state.models.length > 0 ? ` (models: ${state.models.map(displayRoute).join(', ')})` : ''}.`,
    }
  }, { prepend: true })
}
