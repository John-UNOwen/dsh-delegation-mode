// Browser half of dsh-delegation-mode: the Delegate chip and its model menu in the composer's
// right-hand tool row, next to Vision.
//
// Hand-written in DSH's lazy-CJS bundle format (window.__ModuleLoader__.load with a factory that
// returns cordis plugin exports), so there is no build step.
window.__ModuleLoader__.load({
  id: 'dsh-delegation-mode',
  factory: (require) => {
    var module = { exports: {} }
    var React = require('react')
    var h = React.createElement

    var CHANNEL = '/dsh-delegation-mode'
    var STYLE_ID = 'dsh-delegation-mode-style'
    var STRICT_LABEL = 'Strict: deny DSH file-writing and shell tools'

    // Same metrics and tokens as dsh-vision-router's mode toggle.
    var CSS = '' +
      '.ddm-root{position:relative;display:inline-flex;align-items:center;min-width:0}' +
      '.ddm-btn{display:inline-flex;align-items:center;gap:4px;min-width:0;height:28px;padding:0 8px;' +
      'border:none;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);' +
      'font:inherit;font-size:13px;font-weight:500;line-height:20px;cursor:pointer;white-space:nowrap}' +
      '.ddm-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}' +
      '.ddm-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:2px}' +
      '.ddm-btn:disabled{cursor:default;opacity:.45}' +
      '.ddm-btn[data-active="true"]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-button-ghost-active-fill);' +
      'box-shadow:inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border)}' +
      '.ddm-btn[data-active="true"]:hover:not(:disabled){background:var(--dsw-alias-button-ghost-active-hover)}' +
      '.ddm-main{border-top-right-radius:0;border-bottom-right-radius:0;padding-right:6px}' +
      '.ddm-caret{border-top-left-radius:0;border-bottom-left-radius:0;padding:0 4px;margin-left:1px}' +
      '.ddm-label{max-width:180px;overflow:hidden;text-overflow:ellipsis}' +
      // Like Vision's toggle, drop the text on a narrow composer and keep the icon.
      '@media (max-width:460px){.ddm-label{display:none}.ddm-main{padding-right:4px}}' +
      '.ddm-menu{position:absolute;right:0;bottom:calc(100% + 6px);z-index:50;min-width:260px;max-width:min(360px,calc(100vw - 32px));' +
      'max-height:320px;overflow:auto;padding:6px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);' +
      'background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);box-shadow:0 12px 40px #0004;font-size:13px}' +
      '.ddm-group{padding:6px 8px 2px;font-size:11px;font-weight:600;color:var(--dsw-alias-label-tertiary);text-transform:none}' +
      '.ddm-item{display:flex;align-items:center;gap:8px;padding:4px 8px;border-radius:var(--dsw-radius-sm);cursor:pointer;line-height:20px}' +
      '.ddm-item:hover{background:var(--dsw-alias-interactive-bg-hover)}' +
      '.ddm-item input{margin:0;accent-color:var(--dsw-alias-brand-primary)}' +
      '.ddm-row{display:flex;align-items:center;gap:6px;min-width:0}' +
      '.ddm-select{flex:none;max-width:120px;height:24px;padding:0 4px;font:inherit;font-size:12px;' +
      'border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);' +
      'background:transparent;color:var(--dsw-alias-label-primary)}' +
      '.ddm-sep{height:1px;margin:6px 0;background:var(--dsw-alias-border-l3)}' +
      '.ddm-hint{padding:4px 8px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-tertiary)}' +
      '.ddm-error{padding:4px 8px;font-size:12px;line-height:17px;color:var(--dsw-alias-label-error,#d9534f)}'

    function ensureStyle() {
      if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return
      var el = document.createElement('style')
      el.id = STYLE_ID
      el.textContent = CSS
      document.head.appendChild(el)
    }

    function call(rpc, method, payload) {
      return rpc.call(CHANNEL, method, payload).then(function (result) {
        if (result && result.ok) return result.value
        throw new Error((result && result.error && result.error.message) || method + ' failed')
      })
    }

    function noop() {}

    /**
     * Run tasks one at a time, in call order. Two changes in flight can be applied in either
     * order, so the answer kept as the latest may lack the other change.
     */
    function serialize() {
      var tail = Promise.resolve()
      return function (task) {
        var run = tail.then(task)
        tail = run.then(noop, noop)
        return run
      }
    }

    var key = function (r) { return r.provider + '/' + r.model }
    // Same key as the host's routeKey: a provider or model id may contain '/', so the label cannot
    // identify a route.
    var routeKey = function (r) { return JSON.stringify([r.provider, r.model]) }
    var same = function (a, b) { return a.provider === b.provider && a.model === b.model }

    function chipLabel(state) {
      if (!state.enabled) return 'Delegate'
      var n = state.models.length
      if (n === 0) return 'Delegate · no model'
      if (n === 1) return 'Delegate · ' + state.models[0].model
      return 'Delegate · ' + n + ' models'
    }

    // Why a chat has no models to offer. DSH records a chat's subagent model list once, when a
    // fresh chat starts, and only while subagent model selection is on.
    var EMPTY_HINTS = {
      disabled: 'Subagent model selection is off. Turn it on in the Subagent settings (enabled: true, with routes in allowedModels), then start a new chat.',
      seeded: 'This chat was continued from another one, and DSH records the subagent model list only when a fresh chat starts. Its subagents can only use the chat\'s own model. Start a new chat, or use the button below, to delegate to other models.',
      'started-before': 'This chat started before subagent model selection was on, or was imported, so DSH lets its subagents use only the chat\'s own model. Start a new chat, or use the button below, to use the allowed models.',
      unknown: 'No subagent models are available for this chat. Check that subagent-model-selection-settings has enabled: true and routes in allowedModels, then start a new chat.',
    }

    function emptyHint(reason) {
      return EMPTY_HINTS[reason] || EMPTY_HINTS.unknown
    }

    // DSH answers only for live sessions, so an id it does not know may be a new chat or one whose
    // log it has not loaded. The menu must not promise that the models will be recorded.
    var UNLOADED_HINT = 'This chat is not loaded in DSH yet, so the models below are the current allowed ones. '
      + 'A chat that has not started yet records them when DSH starts it. An existing chat has the list it recorded '
      + 'when it started, or none if it never recorded one. The chip shows the recorded list, or why there is none, '
      + 'once DSH loads the chat.'

    /** The note shown when the models are offered for a chat DSH has not loaded. */
    function unloadedHint(source, groups) {
      return source === 'unloaded' && groups.length > 0 ? UNLOADED_HINT : undefined
    }

    /**
     * The effort picker's options: the model's default first (value ''), then each effort it
     * accepts, from least to most.
     */
    function effortOptions(choices) {
      var def = choices.defaultEffort && choices.efforts.find(function (e) { return e.id === choices.defaultEffort })
      var options = [{ value: '', label: def ? 'Default (' + def.name + ')' : 'Default effort' }]
      choices.efforts.forEach(function (e) { options.push({ value: e.id, label: e.name }) })
      return options
    }

    /** Whether the chat can be given the current list: selection is on, the chat just lacks it. */
    function canAdopt(reason) {
      return reason === 'seeded' || reason === 'started-before'
    }

    /**
     * The model list after ticking or unticking `route`. A newly ticked model goes to the end, so
     * the first one ticked stays the default.
     */
    function nextModels(models, route) {
      var has = models.some(function (m) { return same(m, route) })
      return has
        ? models.filter(function (m) { return !same(m, route) })
        : models.concat([route])
    }

    function Icon() {
      // Two arrows fanning out: work handed on.
      return h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: { flex: 'none' } },
        h('circle', { cx: 3.5, cy: 8, r: 1.6 }),
        h('path', { d: 'M5.2 7.2 11 3.5M5.2 8.8 11 12.5' }),
        h('path', { d: 'M9 3.2h2.3v2.3M9 12.8h2.3v-2.3' }))
    }

    function Caret() {
      return h('svg', { viewBox: '0 0 16 16', width: 12, height: 12, fill: 'currentColor', 'aria-hidden': 'true' },
        h('path', { d: 'M4 10l4-4 4 4z' }))
    }

    var EMPTY = { enabled: false, models: [], stale: [], strict: false, efforts: {}, effortChoices: {}, available: [], source: 'none' }

    var DelegateChip = React.memo(function DelegateChip(props) {
      var rpc = props.rpc
      var sessionId = props.sessionId
      var stateHook = React.useState(EMPTY)
      var state = stateHook[0], setState = stateHook[1]
      var openHook = React.useState(false)
      var open = openHook[0], setOpen = openHook[1]
      var errHook = React.useState(undefined)
      var error = errHook[0], setError = errHook[1]
      var loadedHook = React.useState(false)
      var loaded = loadedHook[0], setLoaded = loadedHook[1]
      var tickHook = React.useState(0)
      var tick = tickHook[0], setTick = tickHook[1]
      var rootRef = React.useRef(null)
      var menuRef = React.useRef(null)
      var caretRef = React.useRef(null)
      // Status reads and changes are guarded separately. A status answer is used only if no change
      // started after it was sent and none is still in flight; a change's answer only if it is
      // the latest change.
      var statusSeq = React.useRef(0)
      var commitSeq = React.useRef(0)
      var inFlight = React.useRef(0)
      var commitQueue = React.useRef(serialize())

      React.useEffect(ensureStyle, [])

      // Fetch again when the session changes, when the menu opens or closes, and when the window
      // comes back into view (another window may have changed this session).
      React.useEffect(function () {
        if (!rpc || !sessionId) return
        var mine = ++statusSeq.current
        var commitsAtSend = commitSeq.current
        call(rpc, 'status', { sessionId: sessionId }).then(function (value) {
          if (mine !== statusSeq.current || commitsAtSend !== commitSeq.current || inFlight.current > 0) return
          setState(value)
          setLoaded(true)
          setError(undefined)
        }, function (e) {
          if (mine !== statusSeq.current) return
          setError(e.message)
        })
      }, [rpc, sessionId, open, tick])

      React.useEffect(function () {
        if (typeof window === 'undefined' || typeof document === 'undefined') return
        var refresh = function () { if (document.visibilityState !== 'hidden') setTick(function (t) { return t + 1 }) }
        window.addEventListener('focus', refresh)
        document.addEventListener('visibilitychange', refresh)
        return function () {
          window.removeEventListener('focus', refresh)
          document.removeEventListener('visibilitychange', refresh)
        }
      }, [])

      React.useEffect(function () {
        if (!open) return
        var onDown = function (event) {
          var root = rootRef.current
          if (root && !root.contains(event.target)) setOpen(false)
        }
        var onKey = function (event) {
          if (event.key !== 'Escape') return
          setOpen(false)
          // The menu unmounts; put focus back on the button that opened it.
          if (caretRef.current) caretRef.current.focus()
        }
        document.addEventListener('mousedown', onDown, true)
        document.addEventListener('keydown', onKey, true)
        // Move focus into the panel so keyboard users land on the first checkbox.
        var first = menuRef.current && menuRef.current.querySelector('input')
        if (first) first.focus()
        return function () {
          document.removeEventListener('mousedown', onDown, true)
          document.removeEventListener('keydown', onKey, true)
        }
      }, [open])

      // Optimistic update: show the change at once, put the old state back if the host refuses.
      function commit(optimistic, method, payload) {
        var before = state
        var mine = ++commitSeq.current
        inFlight.current++
        setState(Object.assign({}, state, optimistic))
        setError(undefined)
        // One change in flight at a time: sent together, the host can apply them in either order,
        // and the last answer would then lack the other change.
        var send = commitQueue.current(function () {
          return call(rpc, method, Object.assign({ sessionId: sessionId }, payload))
        })
        send.then(function (value) {
          inFlight.current--
          if (mine === commitSeq.current) setState(value)
        }, function (e) {
          inFlight.current--
          if (mine !== commitSeq.current) return
          setState(before)
          setError(e.message)
          // An earlier queued change may have failed without reverting, so the optimistic state
          // can differ from the host. Read the host state once the queue has drained.
          setTick(function (t) { return t + 1 })
        })
      }

      function toggle() {
        commit({ enabled: !state.enabled }, 'setEnabled', { enabled: !state.enabled })
      }

      function toggleModel(route) {
        var models = nextModels(state.models, route)
        commit({ models: models, stale: [] }, 'setModels', { models: models })
      }

      function dropStale() {
        // Sending only the usable models drops every stale one.
        commit({ stale: [] }, 'setModels', { models: state.models })
      }

      function adopt() {
        commit({}, 'adoptPolicy', {})
      }

      function setEffort(route, value) {
        var efforts = Object.assign({}, state.efforts || {})
        if (value === '') delete efforts[routeKey(route)]
        else efforts[routeKey(route)] = value
        commit({ efforts: efforts }, 'setEffort', { provider: route.provider, model: route.model, effort: value === '' ? null : value })
      }

      function toggleStrict() {
        commit({ strict: !state.strict }, 'setStrict', { strict: !state.strict })
      }

      if (props.isSubagent) return null

      var groups = []
      state.available.forEach(function (route) {
        var g = groups.find(function (x) { return x.provider === route.provider })
        if (!g) { g = { provider: route.provider, routes: [] }; groups.push(g) }
        g.routes.push(route)
      })
      var stale = state.stale || []
      var unloaded = unloadedHint(state.source, groups)

      var label = chipLabel(state)
      var title = state.enabled
        ? 'Delegation mode is on: subagents run on ' + (state.models.map(key).join(', ') || 'their own route (no model selected)')
        : 'Turn on delegation mode for this session'

      var menu = open && h('div', { ref: menuRef, className: 'ddm-menu', role: 'dialog', 'aria-label': 'Delegation settings' },
        groups.length === 0 && h('div', { className: 'ddm-hint' }, emptyHint(state.reason)),
        groups.length === 0 && canAdopt(state.reason) && h('div', { className: 'ddm-hint' },
          h('button', { type: 'button', className: 'ddm-btn', style: { padding: '0 6px', height: 24 },
            'data-active': 'true', onClick: adopt }, 'Use the allowed models in this chat'),
          h('div', { style: { marginTop: 4 } }, 'Adds the current allowedModels to this chat for good. New subagents get them too.')),
        unloaded !== undefined && h('div', { className: 'ddm-hint' }, unloaded),
        groups.map(function (g) {
          return h('div', { key: g.provider, role: 'group', 'aria-label': g.provider },
            h('div', { className: 'ddm-group', 'aria-hidden': 'true' }, g.provider),
            g.routes.map(function (route) {
              var checked = state.models.some(function (m) { return same(m, route) })
              var first = state.models.length > 0 && same(state.models[0], route)
              var choices = (state.effortChoices || {})[routeKey(route)]
              var effort = (state.efforts || {})[routeKey(route)]
              // The picker sits beside the label, not in it, so using it never ticks the box.
              return h('div', { key: routeKey(route), className: 'ddm-row' },
                h('label', { className: 'ddm-item', style: { flex: 1, minWidth: 0 } },
                  h('input', { type: 'checkbox', checked: checked, onChange: function () { toggleModel(route) } }),
                  h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, route.model),
                  first && state.models.length > 1 && h('span', { className: 'ddm-hint', style: { padding: 0 } }, 'default')),
                checked && choices && h('select', {
                  className: 'ddm-select',
                  'aria-label': 'Reasoning effort for ' + route.model,
                  title: 'Reasoning effort for subagents on ' + key(route),
                  value: effort || '',
                  onChange: function (event) { setEffort(route, event.target.value) },
                }, effortOptions(choices).map(function (o) { return h('option', { key: o.value, value: o.value }, o.label) })))
            }))
        }),
        stale.length > 0 && h('div', { role: 'group', 'aria-label': 'Not allowed in this session' },
          h('div', { className: 'ddm-group', 'aria-hidden': 'true' }, 'Not allowed in this session (ignored)'),
          stale.map(function (route) {
            return h('label', { key: routeKey(route), className: 'ddm-item' },
              h('input', { type: 'checkbox', checked: true, onChange: dropStale }),
              h('span', null, key(route)))
          })),
        h('div', { className: 'ddm-sep' }),
        h('label', { className: 'ddm-item' },
          h('input', { type: 'checkbox', checked: state.strict, onChange: toggleStrict }),
          h('span', null, STRICT_LABEL)),
        error !== undefined && h('div', { className: 'ddm-error', role: 'alert' }, error))

      return h('div', { ref: rootRef, className: 'ddm-root', 'data-dsh-delegation-mode': 'true' },
        h('button', {
          type: 'button',
          className: 'ddm-btn ddm-main',
          'data-active': state.enabled ? 'true' : 'false',
          'aria-pressed': state.enabled,
          'aria-label': label,
          title: title,
          disabled: !loaded && error === undefined,
          onClick: toggle,
        }, h(Icon), h('span', { className: 'ddm-label' }, label)),
        h('button', {
          type: 'button',
          ref: caretRef,
          className: 'ddm-btn ddm-caret',
          'data-active': state.enabled ? 'true' : 'false',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'aria-label': 'Delegation settings',
          title: 'Choose delegation models',
          onClick: function () { setOpen(!open) },
        }, h(Caret)),
        !open && error !== undefined && h('span', { className: 'ddm-error', role: 'alert', title: error, style: { maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, error),
        menu)
    })

    module.exports.name = 'dsh-delegation-mode'
    module.exports.inject = ['slots', 'connection', 'sessions']
    module.exports.DelegateChip = DelegateChip
    module.exports.STRICT_LABEL = STRICT_LABEL
    module.exports.chipLabel = chipLabel
    module.exports.nextModels = nextModels
    module.exports.routeKey = routeKey
    module.exports.serialize = serialize
    module.exports.emptyHint = emptyHint
    module.exports.canAdopt = canAdopt
    module.exports.effortOptions = effortOptions
    module.exports.UNLOADED_HINT = UNLOADED_HINT
    module.exports.unloadedHint = unloadedHint
    module.exports.apply = function apply(ctx) {
      var connection = ctx.connection
      var sessions = ctx.sessions
      ctx.slots.inject('conversation.input.right', function () {
        return ctx.slots.register({
          name: 'conversation.input.right',
          id: 'dsh-delegation-mode',
          // Vision's toggle is 40.
          order: 41,
          inject: function (sessionId) {
            // subagentAddress finds a child once its parent's subagent catalog is loaded in this
            // browser; until then the chip shows, and the host ignores it for children anyway.
            var isSubagent = false
            try {
              isSubagent = !!(sessionId && typeof sessions.subagentAddress === 'function'
                && sessions.subagentAddress(sessionId) !== undefined)
            } catch (_) { /* lookup failed: show the chip */ }
            return { rpc: connection.rpc, isSubagent: isSubagent }
          },
        }, DelegateChip)
      })
    }
    return module.exports
  },
})
