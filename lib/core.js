// Pure parts of dsh-delegation-mode: no DSH imports, so `node --test` can load them.

/** @typedef {{ provider: string, model: string }} Route */
/**
 * @typedef {{ enabled: boolean, models: Route[], strict: boolean, efforts: Record<string, string> }} SessionState
 *   `efforts` maps a route label (`provider/model`) to the reasoning effort id its subagents run at;
 *   a route without an entry runs at the model's default.
 */

/** DSH's own tools that write files or run commands. Strict mode denies them for the root agent. */
export const DEFAULT_STRICT_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'pwsh',
  'bash',
  'terminal_send',
  'run_code',
])

/** Provider ids: letters, digits and `._:@+-`. Model ids may also contain `/`. Max 200 chars. */
const PROVIDER_RE = /^[A-Za-z0-9._:@+-]{1,200}$/
const MODEL_RE = /^[A-Za-z0-9._:@+\/-]{1,200}$/

/**
 * Whether a route is safe to show to the model and the user: no whitespace, newlines or markup.
 * @param {{ provider: unknown, model: unknown }} route
 */
export const isSafeRoute = (route) =>
  typeof route.provider === 'string' && PROVIDER_RE.test(route.provider)
  && typeof route.model === 'string' && MODEL_RE.test(route.model)

/**
 * @param {Route} route
 * @returns {string} `provider/model`
 */
export const routeLabel = (route) => `${route.provider}/${route.model}`

/** Reasoning effort ids: letters, digits and `._:-`, at most 64 characters. */
const EFFORT_RE = /^[A-Za-z0-9._:-]{1,64}$/

/** @param {unknown} effort */
export const isSafeEffort = (effort) => typeof effort === 'string' && EFFORT_RE.test(effort)

/**
 * Copy an effort map, keeping entries whose id passes {@link isSafeEffort}.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
export function copyEfforts(raw) {
  /** @type {Record<string, string>} */
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) if (isSafeEffort(value)) out[key] = /** @type {string} */ (value)
  return out
}

/**
 * @param {Route} a
 * @param {Route} b
 */
export const sameRoute = (a, b) => a.provider === b.provider && a.model === b.model

/**
 * Check and copy a route list from an untrusted payload. Drops duplicates, keeps order.
 * @param {unknown} raw
 * @returns {Route[]}
 * @throws when `raw` is not an array of `{ provider, model }` with ids that pass {@link isSafeRoute}.
 */
export function parseRoutes(raw) {
  if (!Array.isArray(raw)) throw new Error('models must be an array')
  /** @type {Route[]} */
  const out = []
  raw.forEach((entry, i) => {
    if (entry === null || typeof entry !== 'object') throw new Error(`models[${i}] must be an object`)
    const { provider, model } = /** @type {Record<string, unknown>} */ (entry)
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
      throw new Error(`models[${i}] needs non-empty provider and model strings`)
    }
    if (!isSafeRoute({ provider, model })) {
      throw new Error(`models[${i}] has characters that are not allowed in a provider or model id`)
    }
    const route = { provider, model }
    if (!out.some((r) => sameRoute(r, route))) out.push(route)
  })
  return out
}

/**
 * Like {@link parseRoutes}, but drops bad entries instead of throwing.
 * @param {unknown} raw
 * @returns {Route[]}
 */
export function filterRoutes(raw) {
  if (!Array.isArray(raw)) return []
  /** @type {Route[]} */
  const out = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const { provider, model } = /** @type {Record<string, unknown>} */ (entry)
    const route = { provider, model }
    if (!isSafeRoute(route)) continue
    const r = /** @type {Route} */ (route)
    if (!out.some((x) => sameRoute(x, r))) out.push(r)
  }
  return out
}

/**
 * Delegation depth of an agent: 0 for a top-level session. Same rule as
 * `delegationDepthOf` in `@deepseek-ai/dsh-subagent`, without its throw.
 * @param {any} agent
 * @returns {number}
 */
export function depthOf(agent) {
  const header = agent?.session?.header?.delegationDepth
  const runtime = agent?.options?.subagentDepth
  const h = Number.isSafeInteger(header) && header > 0 ? header : 0
  const r = Number.isSafeInteger(runtime) && runtime > 0 ? runtime : 0
  return Math.max(h, r)
}

/**
 * Decide the `provider`/`model` a `subagent` call should run with.
 *
 * - Selection empty: leave the call unchanged.
 * - No `provider` and no `model`: use the first selected model.
 * - Names a selected model: keep it.
 * - Anything else (a model outside the selection, or only one of the two fields): use the first
 *   selected model and report what was replaced.
 *
 * Reasoning effort: a call that names a selected model keeps its own `reasoning_effort`; without
 * one it gets the effort set for that model, if any. When the route changes, the call's effort is
 * dropped (an effort id belongs to one model) and the effort set for the new route is used.
 *
 * @param {unknown} args - the call's arguments (frozen; never modified).
 * @param {readonly Route[]} selection
 * @param {Readonly<Record<string, string>>} [efforts] - route label -> effort id.
 * @returns {{ args: unknown, changed: boolean, replaced?: string }}
 *   `replaced` describes the route the call asked for (`provider/model`, or which half it named),
 *   set only when the plugin overrode a route the model chose itself.
 */
export function rewriteArgs(args, selection, efforts = {}) {
  if (selection.length === 0) return { args, changed: false }
  const first = /** @type {Route} */ (selection[0])
  const input = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? /** @type {Record<string, unknown>} */ (args)
    : {}
  const provider = typeof input.provider === 'string' && input.provider !== '' ? input.provider : undefined
  const model = typeof input.model === 'string' && input.model !== '' ? input.model : undefined

  const hasEffort = typeof input.reasoning_effort === 'string' && input.reasoning_effort !== ''
  if (provider !== undefined && model !== undefined && selection.some((r) => sameRoute(r, { provider, model }))) {
    const set = efforts[`${provider}/${model}`]
    if (hasEffort || set === undefined) return { args, changed: false }
    return { args: { ...input, reasoning_effort: set }, changed: true }
  }

  const { reasoning_effort: _effort, ...rest } = input
  const set = efforts[routeLabel(first)]
  const next = { ...rest, provider: first.provider, model: first.model, ...(set !== undefined ? { reasoning_effort: set } : {}) }
  if (provider === undefined && model === undefined) return { args: next, changed: true }
  const replaced = provider !== undefined && model !== undefined
    ? `${provider}/${model}`
    : provider !== undefined
      ? `provider ${provider} with no model`
      : `model ${model} with no provider`
  return { args: next, changed: true, replaced }
}

/**
 * The model a newly created child agent should be switched to, whatever tool started it.
 *
 * A child already on a selected model keeps it (a `subagent` call was rewritten before the child
 * existed); if it has no effort and one is set for that model, it gets that effort. Any other child
 * gets the first selected model, at the effort set for it.
 *
 * @param {{ provider?: string, model?: string, reasoningEffort?: string } | undefined} current -
 *   the child's starting route.
 * @param {readonly Route[]} selection
 * @param {Readonly<Record<string, string>>} [efforts] - route label -> effort id.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 *   undefined when the child should be left alone.
 */
export function childSelection(current, selection, efforts = {}) {
  if (selection.length === 0) return undefined
  if (typeof current?.provider === 'string' && typeof current.model === 'string'
    && selection.some((r) => sameRoute(r, /** @type {Route} */ (current)))) {
    const set = efforts[routeLabel(/** @type {Route} */ (current))]
    if (set === undefined || (typeof current.reasoningEffort === 'string' && current.reasoningEffort !== '')) return undefined
    return { provider: current.provider, model: current.model, reasoningEffort: set }
  }
  const first = /** @type {Route} */ (selection[0])
  const effort = efforts[routeLabel(first)]
  return { provider: first.provider, model: first.model, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }
}

/**
 * The note added to a subagent result when the plugin replaced the route the model asked for.
 * @param {string} replaced
 * @param {Route} used
 * @param {readonly Route[]} selection
 */
export function replacedNote(replaced, used, selection) {
  return `[delegation mode] ${replaced} is not one of the selected models, so this subagent runs on ${routeLabel(used)}. `
    + `Selected models: ${selection.map(routeLabel).join(', ')}.`
}

/**
 * The context note shown to the root agent while delegation mode is on.
 * @param {SessionState} state
 * @param {{ toolName: string, override?: string, strictTools?: readonly string[] }} options
 * @returns {string} empty when the mode is off.
 */
export function delegationNote(state, { toolName, override, strictTools }) {
  if (!state.enabled) return ''
  const efforts = state.efforts ?? {}
  const list = state.models
    .map((r) => {
      const effort = efforts[routeLabel(r)]
      return effort !== undefined ? `${routeLabel(r)} (reasoning effort ${effort})` : routeLabel(r)
    })
    .join(', ')
  if (override !== undefined && override.trim() !== '') {
    return override.replaceAll('{models}', list).replaceAll('{tool}', toolName)
  }
  const lines = [
    'Delegation mode is on for this session.',
    `Do implementation work through the \`${toolName}\` tool instead of doing it yourself.`,
  ]
  if (state.models.length > 0) {
    lines.push(
      `Pass \`provider\` and \`model\` from this list: ${list}. Leave out \`reasoning_effort\` to use the effort set for the model. A call without them, or with a model not on the list, runs on ${routeLabel(/** @type {Route} */ (state.models[0]))}.`,
    )
  } else {
    lines.push('No subagent model is selected, so subagents run on the route you give them, as usual.')
  }
  if (state.strict) {
    const denied = strictTools !== undefined && strictTools.length > 0 ? ` (${strictTools.map((t) => `\`${t}\``).join(', ')})` : ''
    lines.push(`Strict mode is on: the harness's file-writing and shell tools${denied} are denied to you. Do not edit files or run commands yourself with any other tool either. Read and search as needed, and delegate every change.`)
  }
  lines.push('Review the subagents\' results before you reply.')
  return lines.join(' ')
}

/** Per-session state, keyed by the root session id. In memory only. */
export class Registry {
  /** @param {SessionState} defaults */
  constructor(defaults) {
    /** @type {SessionState} */
    this.defaults = { enabled: defaults.enabled, models: [...defaults.models], strict: defaults.strict, efforts: { ...(defaults.efforts ?? {}) } }
    /** @type {Map<string, SessionState>} */
    this.states = new Map()
  }

  /**
   * @param {string} sessionId
   * @returns {SessionState} a copy.
   */
  get(sessionId) {
    const s = this.states.get(sessionId) ?? this.defaults
    return { enabled: s.enabled, models: [...s.models], strict: s.strict, efforts: { ...s.efforts } }
  }

  /**
   * @param {string} sessionId
   * @param {Partial<SessionState>} patch
   * @returns {SessionState}
   */
  update(sessionId, patch) {
    const next = { ...this.get(sessionId), ...patch }
    if (patch.models !== undefined) next.models = [...patch.models]
    if (patch.efforts !== undefined) next.efforts = { ...patch.efforts }
    // A session back at the defaults needs no entry, which keeps the map to sessions that differ.
    if (this.isDefault(next)) this.states.delete(sessionId)
    else this.states.set(sessionId, next)
    return this.get(sessionId)
  }

  /** @param {SessionState} s */
  isDefault(s) {
    const d = this.defaults
    return s.enabled === d.enabled && s.strict === d.strict && s.models.length === d.models.length
      && s.models.every((m, i) => sameRoute(m, /** @type {Route} */ (d.models[i])))
      && sameEfforts(s.efforts, d.efforts)
  }

  /** Number of sessions with their own state. */
  get size() {
    return this.states.size
  }

  /** @param {string} sessionId */
  forget(sessionId) {
    this.states.delete(sessionId)
  }
}

/**
 * @param {Readonly<Record<string, string>>} a
 * @param {Readonly<Record<string, string>>} b
 */
function sameEfforts(a, b) {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}
