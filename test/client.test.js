// Loads lib/client.js the way DSH's module loader does, with a stub React and stub services, and
// checks what apply() registers and the chip's pure helpers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { routeKey as hostRouteKey } from '../lib/core.js'

const A = { provider: 'opencode', model: 'deepseek-v4.1-flash' }
const B = { provider: 'strata-llm', model: 'qwen3.8-flash-next-iq3_xxs' }

let plugin

// Minimal React stub: enough to call the chip component directly and read its tree. Hooks read
// from the mount that the current call belongs to.
let mountedHooks
const React = {
  memo: (f) => f,
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useState(initial) {
    const slot = mountedHooks.slot(initial)
    return [slot.value, (next) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
  },
  useRef(initial) {
    return mountedHooks.slot({ current: initial }).value
  },
  // Effects run only for a chip mounted with `effects`, after each render, when a dependency changed.
  useEffect(fn, deps) {
    if (mountedHooks.effects === undefined) return
    const slot = mountedHooks.slot({})
    if (slot.value.deps?.every((d, i) => d === deps[i])) return
    mountedHooks.effects.push(() => {
      slot.value.cleanup?.()
      slot.value = { deps, cleanup: fn() }
    })
  },
}

globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      assert.equal(id, 'dsh-delegation-mode')
      plugin = factory((name) => {
        assert.equal(name, 'react')
        return React
      })
    },
  },
}
await import('../lib/client.js')

function applyWith({ subagentAddress } = {}) {
  let registration
  const ctx = {
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    sessions: { subagentAddress: subagentAddress ?? (() => undefined) },
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => { registration = { options, component } },
    },
  }
  plugin.apply(ctx)
  return registration
}

function findBy(tree, match) {
  if (tree === null || typeof tree !== 'object') return undefined
  if (tree.props !== undefined && match(tree)) return tree
  for (const child of (tree.children ?? []).flat(Infinity)) {
    const found = findBy(child, match)
    if (found !== undefined) return found
  }
  return undefined
}

/** Render the chip directly, with the stub hooks keeping its state between renders. */
function mountChip(rpc, { effects = false, generation } = {}) {
  const slots = []
  let cursor = 0
  mountedHooks = {
    effects: effects ? [] : undefined,
    slot(initial) {
      const i = cursor++
      if (slots.length <= i) slots.push({ value: initial })
      return slots[i]
    },
  }
  const render = () => {
    cursor = 0
    const tree = plugin.DelegateChip({ rpc, sessionId: 'root', generation })
    for (const run of mountedHooks.effects?.splice(0) ?? []) run()
    return tree
  }
  const button = (className) => {
    const found = findBy(render(), (node) => node.type === 'button' && String(node.props.className).includes(className))
    assert.ok(found !== undefined, `no ${className} button`)
    return found
  }
  return { render, main: () => button('ddm-main'), caret: () => button('ddm-caret') }
}

/** An RPC whose calls stay pending until the test answers them. */
function pendingRpc() {
  const calls = []
  return {
    calls,
    call(method, payload) {
      return new Promise((resolve) => { calls.push({ method, payload, resolve }) })
    },
  }
}

test('the client injects every service it reads', () => {
  assert.deepEqual([...plugin.inject].sort(), ['connection', 'sessions', 'slots'])
})

test('apply registers the chip next to Vision', () => {
  const r = applyWith()
  assert.equal(r.options.name, 'conversation.input.right')
  assert.equal(r.options.order, 41)
  assert.equal(r.component, plugin.DelegateChip)
  assert.equal(r.options.inject('root').isSubagent, false)
})

test('the chip is hidden in a subagent chat', () => {
  const r = applyWith({ subagentAddress: (id) => (id === 'child' ? { parentSessionId: 'root' } : undefined) })
  assert.equal(r.options.inject('child').isSubagent, true)
  assert.equal(r.options.inject('root').isSubagent, false)
})

test('chip label', () => {
  assert.equal(plugin.chipLabel({ enabled: false, models: [A] }), 'Delegate')
  assert.equal(plugin.chipLabel({ enabled: true, models: [] }), 'Delegate · no model')
  assert.equal(plugin.chipLabel({ enabled: true, models: [A] }), 'Delegate · deepseek-v4.1-flash')
  assert.equal(plugin.chipLabel({ enabled: true, models: [A, B] }), 'Delegate · 2 models')
})

test('the strict label names only the tools strict mode denies', () => {
  assert.equal(plugin.STRICT_LABEL, 'Strict: deny DSH file-writing and shell tools')
  assert.doesNotMatch(plugin.STRICT_LABEL, /code/)
})

test('effort maps use a route key, not the display label', () => {
  const one = { provider: 'a/b', model: 'c' }
  const two = { provider: 'a', model: 'b/c' }
  assert.equal(plugin.routeKey(one), hostRouteKey(one), 'client and host agree on the key')
  assert.notEqual(plugin.routeKey(one), plugin.routeKey(two))
})

test('the first model ticked stays the default', () => {
  const afterB = plugin.nextModels([], B)
  const afterA = plugin.nextModels(afterB, A)
  assert.deepEqual(afterA, [B, A])
  assert.deepEqual(plugin.nextModels(afterA, B), [A])
})

test('the empty-menu hint follows the reason', () => {
  assert.match(plugin.emptyHint('disabled'), /is off/)
  assert.equal(plugin.emptyHint(undefined), plugin.emptyHint('unknown'))
})

test('the effort picker lists the default first, then each effort', () => {
  const opts = plugin.effortOptions({ efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' })
  assert.deepEqual(opts, [
    { value: '', label: 'Default (Low)' },
    { value: 'low', label: 'Low' },
    { value: 'high', label: 'High' },
  ])
  assert.equal(plugin.effortOptions({ efforts: [{ id: 'x', name: 'X' }] })[0].label, 'Default effort')
})

test('changes are sent one at a time, in call order', async () => {
  const queue = plugin.serialize()
  const seen = []
  let release
  const gate = new Promise((r) => { release = r })
  const first = queue(async () => {
    seen.push('first start')
    await gate
    seen.push('first end')
  })
  const second = queue(async () => { seen.push('second start') })
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(seen, ['first start'], 'the second change waits for the first')
  release()
  await Promise.all([first, second])
  assert.deepEqual(seen, ['first start', 'first end', 'second start'])
  // A refused change must not block the next one.
  await assert.rejects(queue(async () => { throw new Error('refused') }), /refused/)
  await queue(async () => { seen.push('third start') })
  assert.equal(seen.at(-1), 'third start')
})

test('a change waits for the answer to the change before it', async () => {
  const rpc = pendingRpc()
  const chip = mountChip(rpc)
  const state = (enabled) => ({ enabled, models: [], stale: [], strict: false, efforts: {}, effortChoices: {}, available: [], source: 'none' })
  chip.main().props.onClick()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(rpc.calls.length, 1)
  chip.main().props.onClick()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(rpc.calls.length, 1, 'the second change waits for the first answer')
  assert.equal(chip.main().props['aria-pressed'], false, 'the second change is shown at once')
  rpc.calls[0].resolve({ ok: true, value: state(true) })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(rpc.calls.length, 2, 'the second change is sent after the first answer')
  assert.equal(chip.main().props['aria-pressed'], false, 'the older answer did not replace the newer state')
  rpc.calls[1].resolve({ ok: true, value: state(false) })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(chip.main().props['aria-pressed'], false)
})

const STATE = { enabled: true, models: [A], stale: [B], strict: false, efforts: {}, effortChoices: {}, available: [A], source: 'settings' }

/** A mounted chip with effects, a stub document, and an RPC answered from `answers` by method. */
async function liveChip(answers, { generation } = {}) {
  const heard = {}
  const target = {
    addEventListener(type, fn) { heard[type] = fn },
    removeEventListener(type) { delete heard[type] },
  }
  globalThis.document = { visibilityState: 'visible', getElementById: () => ({}), ...target }
  Object.assign(window, target)
  const sent = []
  const chip = mountChip({
    call: async (_channel, method, payload) => { sent.push({ method, payload }); return answers[method] },
  }, { effects: true, generation })
  const settle = async () => { for (let i = 0; i < 5; i++) { chip.render(); await new Promise((r) => setTimeout(r, 0)) } }
  await settle()
  const alert = () => findBy(chip.render(), (n) => n.props.role === 'alert')?.children[0]
  return { ...chip, sent, settle, alert, heard }
}

test('a refused change keeps its message after the state is read again', async () => {
  const chip = await liveChip({ status: { ok: true, value: STATE }, setEnabled: { ok: false, error: { message: 'refused' } } })
  chip.main().props.onClick()
  await chip.settle()
  assert.deepEqual(chip.sent.map((c) => c.method), ['status', 'setEnabled', 'status'])
  assert.equal(chip.alert(), 'refused')
  // It goes away once the menu was opened and closed.
  chip.caret().props.onClick()
  await chip.settle()
  assert.equal(chip.alert(), 'refused')
  chip.caret().props.onClick()
  await chip.settle()
  assert.equal(chip.alert(), undefined)
})

test('unticking an ignored model asks the host to drop it, not to store a list', async () => {
  const C = { provider: 'x', model: 'y' }
  const value = { ...STATE, enabled: false, models: [], stale: [B, C] }
  const chip = await liveChip({ status: { ok: true, value }, dropStale: { ok: true, value: { ...value, stale: [C] } } })
  chip.caret().props.onClick()
  await chip.settle()
  const group = findBy(chip.render(), (n) => n.props['aria-label'] === 'Not in allowedModels')
  findBy(group, (n) => n.type === 'input').props.onChange()
  await chip.settle()
  assert.deepEqual(chip.sent.filter((c) => c.method !== 'status'), [{ method: 'dropStale', payload: { sessionId: 'root', ...B } }])
})

const statusReads = (chip) => chip.sent.filter((c) => c.method === 'status').length

test('the chip reads the state again when its window comes back', async () => {
  const chip = await liveChip({ status: { ok: true, value: STATE } })
  assert.equal(statusReads(chip), 1)
  chip.heard.focus()
  await chip.settle()
  assert.equal(statusReads(chip), 2)
  document.visibilityState = 'hidden'
  chip.heard.visibilitychange()
  await chip.settle()
  assert.equal(statusReads(chip), 2, 'not while hidden')
  document.visibilityState = 'visible'
  chip.heard.visibilitychange()
  await chip.settle()
  assert.equal(statusReads(chip), 3)
})

test('the chip reads the state again when the host connection is back', async () => {
  let current = { id: 1 }
  let changed
  const generation = { getSnapshot: () => current, subscribe: (fn) => { changed = fn; return () => { changed = undefined } } }
  const chip = await liveChip({ status: { ok: true, value: STATE } }, { generation })
  current = undefined
  changed()
  await chip.settle()
  assert.equal(statusReads(chip), 1, 'not while the connection is down')
  current = { id: 2 }
  changed()
  await chip.settle()
  assert.equal(statusReads(chip), 2)
})

test('the open menu asks again while an effort list is still being read', async (t) => {
  const answers = { status: { ok: true, value: { ...STATE, effortsPending: true } } }
  const chip = await liveChip(answers)
  chip.caret().props.onClick()
  await chip.settle()
  const before = statusReads(chip)
  answers.status = { ok: true, value: { ...STATE, effortsPending: false } }
  await new Promise((r) => setTimeout(r, 1100))
  await chip.settle()
  assert.equal(statusReads(chip), before + 1)
  await new Promise((r) => setTimeout(r, 1100))
  await chip.settle()
  assert.equal(statusReads(chip), before + 1, 'and stops once it has the list')
})
