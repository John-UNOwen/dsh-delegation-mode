// Host half of dsh-delegation-mode.
//
// Per root session, when the composer's Delegate chip is on:
// - a runtime-context note tells the root agent to delegate and which models it may use;
// - `subagent` calls get a selected `provider`/`model` (tools/execute, before the concurrency
//   limiter reads the provider);
// - in strict mode, the tools in `strictTools` (DSH's file-writing, shell and code-running tools)
//   are denied to the root agent. Claude Code's built-in tools never reach DSH and are not covered.
// Subagents (delegation depth > 0) are never touched.

import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_STRICT_TOOLS,
  Registry,
  delegationNote,
  depthOf,
  filterRoutes,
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
})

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
  const registry = new Registry({
    enabled: config.defaultEnabled === true,
    models: defaultModels,
    strict: config.defaultStrict === true,
  })

  /** @type {any} */ let sessions
  /** @type {any} */ let policyHandle

  ctx.inject(['sessions'], (scope) => {
    sessions = scope.sessions
    scope.effect(() => () => { sessions = undefined }, `${name}: sessions`)
  })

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
  function policyOf(sessionId) {
    try {
      const session = sessions?.get?.(sessionId)
      if (session === undefined || policyHandle === undefined) return undefined
      const routes = filterRoutes(policyHandle.stateOf(session))
      return routes.length > 0 ? routes : undefined
    } catch {
      return undefined
    }
  }

  /**
   * The models a session may delegate to. Without a recorded policy DSH only lets a child run on
   * the parent's own route, so there is nothing to offer.
   */
  function available(sessionId) {
    const policy = policyOf(sessionId)
    return policy !== undefined ? { source: 'session', models: policy } : { source: 'none', models: [] }
  }

  /**
   * The session's state with its selection reconciled with the policy: `models` keeps only allowed
   * routes, in selection order; `stale` lists stored ones the policy does not allow (from
   * `defaultModels`, or a policy that changed). Only `models` is ever used.
   */
  function effective(sessionId) {
    const state = registry.get(sessionId)
    const { source, models: allowed } = available(sessionId)
    const isAllowed = (m) => allowed.some((a) => sameRoute(a, m))
    return {
      ...state,
      models: state.models.filter(isAllowed),
      stale: state.models.filter((m) => !isAllowed(m)),
      available: allowed,
      source,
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
          return ok(effective(sessionId))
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
          return ok(effective(sessionId))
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
              : 'This session has no subagent model policy, so no model can be selected.'
            return fail(`not allowed for this session: ${added.map(routeLabel).join(', ')}. ${allowedText}`)
          }
          registry.update(sessionId, { models: models.filter(isAllowed) })
          return ok(effective(sessionId))
        }
        case 'setStrict': {
          if (typeof payload.strict !== 'boolean') return fail('setStrict requires strict:boolean')
          registry.update(sessionId, { strict: payload.strict })
          return ok(effective(sessionId))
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
    const state = effective(String(exec.agent.id))
    if (!state.enabled || state.models.length === 0) return next()
    const out = rewriteArgs(exec.arguments, state.models)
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

  // ---- Strict mode ---------------------------------------------------------------------------

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!strictTools.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    const state = effective(String(exec.agent.id))
    if (!state.enabled || !state.strict) return next()
    return {
      kind: 'deny',
      reason: `Delegation mode (strict) is on: \`${exec.name}\` is not available to you in this session. `
        + `Delegate this change with \`${primaryTool}\`${state.models.length > 0 ? ` (models: ${state.models.map(routeLabel).join(', ')})` : ''}.`,
    }
  }, { prepend: true })
}
