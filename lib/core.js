// Pure parts of dsh-delegation-mode: no DSH imports, so `node --test` can load them.

/** @typedef {{ provider: string, model: string }} Route */
/** @typedef {{ enabled: boolean, models: Route[], strict: boolean }} SessionState */

/** DSH's own tools that write files or run commands. Strict mode denies them for the root agent. */
export const DEFAULT_STRICT_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'str_replace_editor',
  'pwsh',
  'bash',
  'terminal_send',
])

/**
 * @param {Route} route
 * @returns {string} `provider/model`
 */
export const routeLabel = (route) => `${route.provider}/${route.model}`

/**
 * @param {Route} a
 * @param {Route} b
 */
export const sameRoute = (a, b) => a.provider === b.provider && a.model === b.model

/**
 * Check and copy a route list from an untrusted payload. Drops duplicates, keeps order.
 * @param {unknown} raw
 * @returns {Route[]}
 * @throws when `raw` is not an array of `{ provider, model }` with non-empty strings.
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
    const route = { provider, model }
    if (!out.some((r) => sameRoute(r, route))) out.push(route)
  })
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
 * `reasoning_effort` is dropped when the route changes, because an effort id belongs to a model.
 *
 * @param {unknown} args - the call's arguments (frozen; never modified).
 * @param {readonly Route[]} selection
 * @returns {{ args: unknown, changed: boolean, replaced?: string }}
 *   `replaced` is the label of the route the call asked for, set only when the plugin overrode a
 *   route the model chose itself.
 */
export function rewriteArgs(args, selection) {
  if (selection.length === 0) return { args, changed: false }
  const first = /** @type {Route} */ (selection[0])
  const input = args !== null && typeof args === 'object' && !Array.isArray(args)
    ? /** @type {Record<string, unknown>} */ (args)
    : {}
  const provider = typeof input.provider === 'string' && input.provider !== '' ? input.provider : undefined
  const model = typeof input.model === 'string' && input.model !== '' ? input.model : undefined

  if (provider !== undefined && model !== undefined && selection.some((r) => sameRoute(r, { provider, model }))) {
    return { args, changed: false }
  }

  const { reasoning_effort: _effort, ...rest } = input
  const next = { ...rest, provider: first.provider, model: first.model }
  if (provider === undefined && model === undefined) return { args: next, changed: true }
  return { args: next, changed: true, replaced: `${provider ?? '?'}/${model ?? '?'}` }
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
 * @param {{ toolName: string, override?: string }} options
 * @returns {string} empty when the mode is off.
 */
export function delegationNote(state, { toolName, override }) {
  if (!state.enabled) return ''
  const list = state.models.map(routeLabel).join(', ')
  if (override !== undefined && override.trim() !== '') {
    return override.replaceAll('{models}', list).replaceAll('{tool}', toolName)
  }
  const lines = [
    'Delegation mode is on for this session.',
    `Do implementation work through the \`${toolName}\` tool instead of doing it yourself.`,
  ]
  if (state.models.length > 0) {
    lines.push(
      `Pass \`provider\` and \`model\` from this list: ${list}. A call without them, or with a model not on the list, runs on ${routeLabel(/** @type {Route} */ (state.models[0]))}.`,
    )
  }
  if (state.strict) {
    lines.push('Strict mode is on: do not edit files or run commands yourself, with any tool; your file-writing and shell tools are denied. Read and search as needed, and delegate every change.')
  }
  lines.push('Review the subagents\' results before you reply.')
  return lines.join(' ')
}

/** Per-session state, keyed by the root session id. In memory only. */
export class Registry {
  /** @param {SessionState} defaults */
  constructor(defaults) {
    /** @type {SessionState} */
    this.defaults = { enabled: defaults.enabled, models: [...defaults.models], strict: defaults.strict }
    /** @type {Map<string, SessionState>} */
    this.states = new Map()
  }

  /**
   * @param {string} sessionId
   * @returns {SessionState} a copy.
   */
  get(sessionId) {
    const s = this.states.get(sessionId) ?? this.defaults
    return { enabled: s.enabled, models: [...s.models], strict: s.strict }
  }

  /**
   * @param {string} sessionId
   * @param {Partial<SessionState>} patch
   * @returns {SessionState}
   */
  update(sessionId, patch) {
    const next = { ...this.get(sessionId), ...patch }
    if (patch.models !== undefined) next.models = [...patch.models]
    this.states.set(sessionId, next)
    return this.get(sessionId)
  }

  /** @param {string} sessionId */
  forget(sessionId) {
    this.states.delete(sessionId)
  }
}
