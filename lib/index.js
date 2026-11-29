// Host half of dsh-delegation-mode.
//
// Per root session, when the composer's Delegate chip is on:
// - a runtime-context note tells the root agent to delegate and which models it may use;
// - `subagent` calls get a selected `provider`/`model` (tools/execute, before the concurrency
//   limiter reads the provider);
// - in strict mode, DSH's own file-writing and shell tools are denied to the root agent.
// Subagents (delegation depth > 0) are never touched.

import z from '@deepseek-ai/schemastery'
import {
  DEFAULT_STRICT_TOOLS,
  Registry,
  delegationNote,
  depthOf,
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

const Route = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
})

export const Config = z.object({
  defaultEnabled: z.boolean().default(false).description('Delegate chip state for a session nobody has toggled yet.'),
  defaultModels: z.array(Route).default([]).description('Models selected by default. Empty: the first available model is selected when the chip is turned on.'),
  models: z.array(Route).default([]).description('Models to offer when a session has no recorded subagent model-selection policy. A session with a policy offers exactly its policy routes.'),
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
    try {
      const routes = parseRoutes(event.data?.allowedModels)
      return routes.length > 0 ? routes : policy
    } catch {
      return policy
    }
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
  const defaultModels = safeRoutes(config.defaultModels)
  const fallbackModels = safeRoutes(config.models)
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
      const state = policyHandle.stateOf(session)
      return Array.isArray(state) && state.length > 0 ? safeRoutes(state) : undefined
    } catch {
      return undefined
    }
  }

  /** The models a session may delegate to, and where the list came from. */
  function available(sessionId) {
    const policy = policyOf(sessionId)
    if (policy !== undefined) return { source: 'session', models: policy }
    const merged = [...fallbackModels]
    for (const route of defaultModels) if (!merged.some((r) => sameRoute(r, route))) merged.push(route)
    return { source: 'config', models: merged }
  }

  function status(sessionId) {
    const state = registry.get(sessionId)
    const { source, models } = available(sessionId)
    return { ...state, available: models, source }
  }

  // ---- RPC -----------------------------------------------------------------------------------

  const handler = async (endpoint, payload) => {
    try {
      const sessionId = payload?.sessionId
      if (typeof sessionId !== 'string' || sessionId === '') return fail(`${endpoint} requires sessionId:string`)
      switch (endpoint) {
        case 'status':
        case 'listModels':
          return ok(status(sessionId))
        case 'setEnabled': {
          if (typeof payload.enabled !== 'boolean') return fail('setEnabled requires enabled:boolean')
          const patch = { enabled: payload.enabled }
          if (payload.enabled && registry.get(sessionId).models.length === 0) {
            const first = available(sessionId).models[0]
            if (first !== undefined) patch.models = [first]
          }
          registry.update(sessionId, patch)
          return ok(status(sessionId))
        }
        case 'setModels': {
          const models = parseRoutes(payload.models)
          const { source, models: allowed } = available(sessionId)
          if (source === 'session') {
            const outside = models.filter((m) => !allowed.some((a) => sameRoute(a, m)))
            if (outside.length > 0) {
              return fail(`not allowed for this session: ${outside.map(routeLabel).join(', ')}. Allowed: ${allowed.map(routeLabel).join(', ')}`)
            }
          }
          registry.update(sessionId, { models })
          return ok(status(sessionId))
        }
        case 'setStrict': {
          if (typeof payload.strict !== 'boolean') return fail('setStrict requires strict:boolean')
          registry.update(sessionId, { strict: payload.strict })
          return ok(status(sessionId))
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
        return delegationNote(registry.get(String(agent.id)), { toolName: primaryTool, override: config.noteText })
      },
    }), `${name}: delegation note`)
  })

  // ---- Rewrite subagent calls ----------------------------------------------------------------

  /** callId -> note for the result, set when the plugin overrode a route the model chose. */
  const pendingNotes = new Map()

  // Prepended so it runs before dsh-subagent-concurrency-limit's lane listener, which reads
  // `exec.arguments.provider` and is registered without prepend.
  ctx.on('tools/execute', async (exec, next) => {
    if (!toolNames.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    const state = registry.get(String(exec.agent.id))
    if (!state.enabled || state.models.length === 0) return next()
    const out = rewriteArgs(exec.arguments, state.models)
    if (out.changed) {
      // The arguments object is deep-frozen; the execution object is not, so replace it.
      exec.arguments = Object.freeze(out.args)
      if (out.replaced !== undefined) {
        pendingNotes.set(exec.callId, replacedNote(out.replaced, state.models[0], state.models))
      }
    }
    return next()
  }, { prepend: true })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const note = pendingNotes.get(exec.callId)
    if (note === undefined) return next()
    pendingNotes.delete(exec.callId)
    const decision = await next()
    if (decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const content = decision.content ?? result.content ?? []
    return { ...decision, content: [...content, { type: 'text', text: note }] }
  })

  // ---- Strict mode ---------------------------------------------------------------------------

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!strictTools.has(exec.name) || exec.agent === undefined || depthOf(exec.agent) > 0) return next()
    const state = registry.get(String(exec.agent.id))
    if (!state.enabled || !state.strict) return next()
    return {
      kind: 'deny',
      reason: `Delegation mode (strict) is on: \`${exec.name}\` is not available to you in this session. `
        + `Delegate this change with \`${primaryTool}\`${state.models.length > 0 ? ` (models: ${state.models.map(routeLabel).join(', ')})` : ''}.`,
    }
  }, { prepend: true })
}

function safeRoutes(raw) {
  try {
    return parseRoutes(raw ?? [])
  } catch {
    return []
  }
}
