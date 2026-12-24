// Pure parts of dsh-delegation-mode: no DSH imports, so `node --test` can load them.

/** @typedef {{ provider: string, model: string }} Route */
/**
 * @typedef {{ enabled: boolean, models: Route[], strict: boolean, efforts: Record<string, string> }} SessionState
 *   `efforts` maps a route key (see {@link routeKey}) to the reasoning effort id its subagents run
 *   at. A route without an entry runs at the model's default.
 */

/**
 * DSH's own tools that write files or run commands. Strict mode denies them for the root agent.
 * `run_code` is left out: in the `ptc` preset it is the only tool the agent can call directly, so
 * denying it blocks delegation entirely. A program it runs can still touch files and processes,
 * which DSH hooks cannot see.
 */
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
 * Whether a value has the route shape DSH accepts: two non-empty strings. DSH allows any
 * characters in an id (`assertAllowedModelRoutes`), so there is no charset to check.
 * @param {{ provider?: unknown, model?: unknown }} route
 */
export const isRoute = (route) =>
  typeof route?.provider === 'string' && route.provider !== ''
  && typeof route?.model === 'string' && route.model !== ''

/**
 * @param {Route} route
 * @returns {string} `provider/model`
 */
export const routeLabel = (route) => `${route.provider}/${route.model}`

/**
 * Stable key for a route in effort maps. The label cannot be the key: ids may contain `/`, so
 * two different routes can share a label.
 * @param {Route} route
 */
export const routeKey = (route) => JSON.stringify([route.provider, route.model])

/** Longest id shown to the model or user. Longer text is cut off. */
const MAX_DISPLAY_LENGTH = 200

/**
 * Make untrusted text safe to show to the model: no control characters or line breaks, one line,
 * bounded length. Display only. Ids are stored and compared raw.
 * @param {unknown} value
 */
export function displayText(value) {
  if (typeof value !== 'string') return ''
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim()
  return line.length > MAX_DISPLAY_LENGTH ? `${line.slice(0, MAX_DISPLAY_LENGTH)}...` : line
}

/** A route label for the note, a tool result or an error. @param {Route} route */
export const displayRoute = (route) => displayText(routeLabel(route))

/**
 * Whether a value can be a reasoning effort id. DSH allows any string (`ReasoningEffortId` does not
 * validate), so an id is stored and sent raw, and shown through {@link displayText}.
 * @param {unknown} effort
 */
export const isEffortId = (effort) => typeof effort === 'string' && effort !== ''

/**
 * Copy an effort map, keeping entries whose id passes {@link isEffortId}.
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
export function copyEfforts(raw) {
  /** @type {Record<string, string>} */
  const out = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw)) if (isEffortId(value)) out[key] = /** @type {string} */ (value)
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
 * @throws when `raw` is not an array of `{ provider, model }` with non-empty string ids.
 */
export function parseRoutes(raw) {
  if (!Array.isArray(raw)) throw new Error('models must be an array')
  /** @type {Map<string, Route>} */
  const out = new Map()
  raw.forEach((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`models[${i}] must be an object`)
    const { provider, model } = /** @type {Record<string, unknown>} */ (entry)
    if (!isRoute({ provider, model })) throw new Error(`models[${i}] needs non-empty provider and model strings`)
    const route = { provider, model }
    const key = routeKey(route)
    if (!out.has(key)) out.set(key, route)
  })
  return [...out.values()]
}

/**
 * Like {@link parseRoutes}, but drops bad entries instead of throwing.
 * @param {unknown} raw
 * @returns {Route[]}
 */
export function filterRoutes(raw) {
  if (!Array.isArray(raw)) return []
  /** @type {Map<string, Route>} */
  const out = new Map()
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const { provider, model } = /** @type {Record<string, unknown>} */ (entry)
    const route = { provider, model }
    if (!isRoute(route)) continue
    const r = /** @type {Route} */ (route)
    const key = routeKey(r)
    if (!out.has(key)) out.set(key, r)
  }
  return [...out.values()]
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
 * @param {Readonly<Record<string, string>>} [efforts] - route key -> effort id.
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
    const set = efforts[routeKey({ provider, model })]
    if (hasEffort || set === undefined) return { args, changed: false }
    return { args: { ...input, reasoning_effort: set }, changed: true }
  }

  const { reasoning_effort: _effort, ...rest } = input
  const set = efforts[routeKey(first)]
  const next = { ...rest, provider: first.provider, model: first.model, ...(set !== undefined ? { reasoning_effort: set } : {}) }
  if (provider === undefined && model === undefined) return { args: next, changed: true }
  const replaced = provider !== undefined && model !== undefined
    ? routeLabel({ provider, model })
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
 * @param {Readonly<Record<string, string>>} [efforts] - route key -> effort id.
 * @returns {{ provider: string, model: string, reasoningEffort?: string } | undefined}
 *   undefined when the child should be left alone.
 */
export function childSelection(current, selection, efforts = {}) {
  if (selection.length === 0) return undefined
  if (typeof current?.provider === 'string' && typeof current.model === 'string'
    && selection.some((r) => sameRoute(r, /** @type {Route} */ (current)))) {
    const set = efforts[routeKey(/** @type {Route} */ (current))]
    if (set === undefined || (typeof current.reasoningEffort === 'string' && current.reasoningEffort !== '')) return undefined
    return { provider: current.provider, model: current.model, reasoningEffort: set }
  }
  const first = /** @type {Route} */ (selection[0])
  const effort = efforts[routeKey(first)]
  return { provider: first.provider, model: first.model, ...(effort !== undefined ? { reasoningEffort: effort } : {}) }
}

/**
 * The note added to a subagent result when the plugin replaced the route the model asked for.
 * @param {string} replaced
 * @param {Route} used
 * @param {readonly Route[]} selection
 */
export function replacedNote(replaced, used, selection) {
  return `[delegation mode] ${displayText(replaced)} is not one of the selected models, so this subagent runs on ${displayRoute(used)}. `
    + `Selected models: ${selection.map(displayRoute).join(', ')}.`
}

/**
 * The context note shown to the root agent while delegation mode is on.
 * @param {SessionState & { unsaved?: boolean, hasSaved?: boolean }} state - `unsaved`: DSH's saved list
 *   for the chat lacks a selected model, or there is none (`hasSaved` false).
 * @param {{ toolName: string, override?: string, strictTools?: readonly string[], takesModel?: boolean }} options
 *   `takesModel` false: the tool has no `provider` and `model` arguments.
 * @returns {string} empty when the mode is off.
 */
export function delegationNote(state, { toolName, override, strictTools, takesModel = true }) {
  if (!state.enabled) return ''
  const efforts = state.efforts ?? {}
  const list = state.models
    .map((r) => {
      const effort = efforts[routeKey(r)]
      return effort !== undefined ? `${displayRoute(r)} (reasoning effort ${displayText(effort)})` : displayRoute(r)
    })
    .join(', ')
  if (override !== undefined && override.trim() !== '') {
    // One pass with a function: an id may contain `$&` or `{tool}`, which must stay as they are.
    return override.replace(/\{(models|tool)\}/g, (_, field) => (field === 'models' ? list : toolName))
  }
  const lines = [
    'Delegation mode is on for this session.',
    `Do implementation work through the \`${toolName}\` tool instead of doing it yourself.`,
  ]
  if (state.models.length > 0 && !takesModel) {
    lines.push(`Subagents run on ${displayRoute(/** @type {Route} */ (state.models[0]))}. \`${toolName}\` takes no \`provider\` or \`model\` here, so do not pass them.`)
  } else if (state.models.length > 0) {
    lines.push(
      `Pass \`provider\` and \`model\` from this list: ${list}. Leave out \`reasoning_effort\` to use the effort set for the model. A call without them, or with a model not on the list, runs on ${displayRoute(/** @type {Route} */ (state.models[0]))}.`,
    )
    if (state.unsaved === true) {
      const why = state.hasSaved === false
        ? 'This list is the user\'s current setting. This chat has no saved list, so `list_subagent_models` does not show it. Ignore that tool'
        : 'This list is the user\'s current setting and replaces the older one saved with this chat. `list_subagent_models` still shows the older one, so ignore it'
      lines.push(`${why}: every model listed here works with \`${toolName}\`.`)
    }
  } else {
    lines.push('No subagent model is selected, so subagents run on the route you give them, as usual.')
  }
  if (state.strict) {
    // The host denies exactly this list, so an empty one must not read as a denial. No list means
    // the config default, the same set the host denies when `strictTools` is not set.
    const tools = strictTools ?? DEFAULT_STRICT_TOOLS
    const caveat = tools.includes('run_code')
      ? ''
      : tools.length === 0
        ? ' `run_code` stays callable, and a program it runs can touch files and processes directly under the OS sandbox, where DSH hooks cannot see it.'
        : ' `run_code` is not among the denied tools. A program it runs can still touch files and processes directly under the OS sandbox, and DSH hooks cannot see those operations, so do not use it to make changes.'
    const opening = tools.length === 0
      ? 'Strict mode is on, but no tools are configured to be denied, so it denies nothing.'
      : `Strict mode is on: the harness's file-writing and shell tools (${tools.map((t) => `\`${t}\``).join(', ')}) are denied to you.`
    lines.push(tools.length === 0
      ? `${opening}${caveat} Do not edit files or run commands yourself: read and search as needed, and delegate every change.`
      : `${opening}${caveat} Do not edit files or run commands yourself with any other tool either. Read and search as needed, and delegate every change.`)
  }
  lines.push('Review the subagents\' results before you reply.')
  return lines.join(' ')
}

/** Sessions the registry remembers at most. Past this the oldest is evicted. */
const MAX_SESSIONS = 1000

/**
 * Per-session state, keyed by the root session id. In memory only, and bounded: the RPC accepts
 * any well-formed id, so the cap is what keeps a long-lived process from growing.
 */
export class Registry {
  /**
   * @param {SessionState} defaults
   * @param {{ warn?: (message: string) => void }} [options] - `warn` is called once, when the
   *   registry first fills up and drops its oldest sessions.
   */
  constructor(defaults, { warn } = {}) {
    /** @type {SessionState} */
    this.defaults = { enabled: defaults.enabled, models: [...defaults.models], strict: defaults.strict, efforts: { ...(defaults.efforts ?? {}) } }
    /** @type {Map<string, SessionState>} */
    this.states = new Map()
    /** Sessions whose model list the user picked, an empty one included: auto-pick leaves these. */
    this.explicitModels = new Set()
    this.warn = warn
    this.pruned = false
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
    // A session back at the defaults needs no entry. An explicit model list keeps one: its marker
    // has to share the entry's lifetime, so this map bounds both structures.
    if (this.isDefault(next) && !this.explicitModels.has(sessionId)) this.states.delete(sessionId)
    else this.states.set(sessionId, next)
    this.prune()
    return this.get(sessionId)
  }

  /**
   * Evict the oldest sessions past the cap, the first inserted first. A chat DSH has not loaded
   * yet is a valid id, so a session cannot be checked for existence before its state is stored.
   */
  prune() {
    let dropped = 0
    while (this.states.size > MAX_SESSIONS) {
      const oldest = /** @type {string} */ (this.states.keys().next().value)
      this.forget(oldest)
      dropped++
    }
    if (dropped === 0 || this.pruned) return
    this.pruned = true
    this.warn?.(`dropped ${dropped} of the oldest sessions, at most ${MAX_SESSIONS} are kept`)
  }

  /**
   * Store the model list the user picked. An empty list is a choice too: auto-pick must not refill
   * it, so the session stays explicit even when its state matches the defaults.
   * @param {string} sessionId
   * @param {Route[]} models
   * @returns {SessionState}
   */
  setModels(sessionId, models) {
    this.explicitModels.add(sessionId)
    return this.update(sessionId, { models })
  }

  /**
   * Remove models that can no longer be used from the stored list. Unlike unticking them, this is
   * not a choice to have no model: if none is left, the session counts as never picked.
   * @param {string} sessionId
   * @param {readonly Route[]} routes
   * @returns {SessionState}
   */
  dropModels(sessionId, routes) {
    const { models } = this.get(sessionId)
    const left = models.filter((m) => !routes.some((r) => sameRoute(m, r)))
    if (left.length === models.length) return this.get(sessionId)
    if (left.length === 0) this.explicitModels.delete(sessionId)
    return this.update(sessionId, { models: left })
  }

  /** @param {string} sessionId */
  hasExplicitModels(sessionId) {
    return this.explicitModels.has(sessionId)
  }

  /** @param {SessionState} s */
  isDefault(s) {
    const d = this.defaults
    return s.enabled === d.enabled && s.strict === d.strict && s.models.length === d.models.length
      && s.models.every((m, i) => sameRoute(m, /** @type {Route} */ (d.models[i])))
      && sameEfforts(s.efforts, d.efforts)
  }

  /** Number of sessions the registry remembers. */
  get size() {
    return this.states.size
  }

  /**
   * Drop a session's state. Not wired to `session/disposed`: a closed chat can be reopened under
   * the same id, and its chip state must not reset. The cap bounds growth instead.
   * @param {string} sessionId
   */
  forget(sessionId) {
    this.states.delete(sessionId)
    this.explicitModels.delete(sessionId)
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
