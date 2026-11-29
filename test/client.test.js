// Loads lib/client.js the way DSH's module loader does, with a stub React and stub services, and
// checks what apply() registers and the chip's pure helpers.
import { test } from 'node:test'
import assert from 'node:assert/strict'

const A = { provider: 'opencode', model: 'deepseek-v4.1-flash' }
const B = { provider: 'strata-llm', model: 'qwen3.8-flash-next-iq3_xxs' }

let plugin
globalThis.window = {
  __ModuleLoader__: {
    load({ id, factory }) {
      assert.equal(id, 'dsh-delegation-mode')
      const React = { memo: (f) => f, createElement: () => null }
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

test('the first model ticked stays the default', () => {
  const afterB = plugin.nextModels([], B)
  const afterA = plugin.nextModels(afterB, A)
  assert.deepEqual(afterA, [B, A])
  assert.deepEqual(plugin.nextModels(afterA, B), [A])
})

test('the empty-menu hint follows the reason', () => {
  assert.match(plugin.emptyHint('seeded'), /continued from another one/)
  assert.match(plugin.emptyHint('started-before'), /started before/)
  assert.match(plugin.emptyHint('disabled'), /is off/)
  assert.equal(plugin.emptyHint(undefined), plugin.emptyHint('unknown'))
})

test('the add-models button shows only when the chat just lacks a list', () => {
  assert.equal(plugin.canAdopt('seeded'), true)
  assert.equal(plugin.canAdopt('started-before'), true)
  assert.equal(plugin.canAdopt('disabled'), false)
  assert.equal(plugin.canAdopt(undefined), false)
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
