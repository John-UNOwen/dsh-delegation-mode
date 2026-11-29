// Drives lib/index.js through a fake cordis context: the hooks and RPC handler it registers are
// captured and called the way DSH's tool pipeline and web server would call them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply, Config } from '../lib/index.js'

const A = { provider: 'opencode', model: 'deepseek-v4.1-flash' }
const B = { provider: 'strata-llm', model: 'qwen3.8-flash-next-iq3_xxs' }

function harness(config = {}, { policy } = {}) {
  const listeners = {}
  const services = {}
  let rpc
  let context
  const session = { header: {} }
  const ctx = {
    logger: { warn() {} },
    on(event, fn, opts) {
      ;(listeners[event] ??= []).push({ fn, prepend: opts?.prepend === true })
    },
    effect(fn) { fn() },
    inject(names, fn) {
      const scope = { effect: (f) => f() }
      for (const n of names) scope[n] = services[n]
      if (names.includes('webServer')) {
        scope.webServer = { register: (route) => { rpc = route } }
        scope.connection = { requestRejection: () => undefined }
      }
      if (names.every((n) => scope[n] !== undefined)) fn(scope)
    },
  }
  services.sessions = { get: (id) => (id === 'root' ? session : undefined) }
  services.sessionProjections = {
    register: async () => ({ stateOf: () => policy ?? null, dispose: async () => {} }),
  }
  services.systemPrompt = {
    getContextOrder: () => 120,
    context: (c) => { context = c; return () => {} },
  }
  apply(ctx, Config(config))
  const root = { id: 'root', session, options: {} }
  const child = { id: 'child', session: { header: { delegationDepth: 1 } }, options: {} }
  const handler = async (method, payload) => {
    // The mounted route only speaks HTTP, so send it the envelope through a fake req/res.
    const body = JSON.stringify({ type: 'client-request', rpcId: '1', method, payload })
    const req = (async function* () { yield Buffer.from(body) })()
    Object.assign(req, { method: 'POST', url: `/dsh-delegation-mode/${method}`, headers: { 'content-type': 'application/json' }, destroy() {} })
    let out = ''
    const res = { writeHead() {}, on() {}, off() {}, end(chunk) { out = chunk } }
    await rpc.handler(req, res)
    return JSON.parse(out).result
  }
  const run = async (event, ...args) => {
    const list = [...listeners[event] ?? []]
    const ordered = [...list.filter((l) => l.prepend), ...list.filter((l) => !l.prepend)]
    const last = args.pop()
    const step = (i) => (i < ordered.length ? ordered[i].fn(...args, () => step(i + 1)) : last())
    return step(0)
  }
  // Let the async projection registration settle.
  return new Promise((r) => setTimeout(r, 0)).then(() => ({ handler, run, root, child, note: () => context }))
}

const exec = (agent, args, name = 'subagent') => ({ name, agent, callId: 'c1', arguments: Object.freeze(args) })

test('off: subagent call is untouched and no note', async () => {
  const h = await harness({ defaultModels: [A] })
  const e = exec(h.root, { prompt: 'x' })
  let seen
  await h.run('tools/execute', e, async () => { seen = e.arguments })
  assert.deepEqual(seen, { prompt: 'x' })
  assert.equal(h.note().text({ agent: h.root }), '')
})

test('on: call without a model gets the first selected one; note is set', async () => {
  const h = await harness({}, { policy: [A, B] })
  const st = await h.handler('setEnabled', { sessionId: 'root', enabled: true })
  assert.equal(st.ok, true)
  assert.deepEqual(st.value.models, [A], 'enabling with nothing selected picks the first policy route')
  assert.equal(st.value.source, 'session')
  const e = exec(h.root, { prompt: 'x' })
  let seen
  await h.run('tools/execute', e, async () => { seen = e.arguments })
  assert.deepEqual(seen, { prompt: 'x', ...A })
  assert.match(h.note().text({ agent: h.root }), /Delegation mode is on/)
  assert.equal(h.note().text({ agent: h.child }), '')
})

test('a model outside the selection is replaced and the result says so', async () => {
  const h = await harness({}, { policy: [A, B] })
  await h.handler('setModels', { sessionId: 'root', models: [B, A] })
  await h.handler('setEnabled', { sessionId: 'root', enabled: true })
  const e = exec(h.root, { prompt: 'x', provider: 'claude-code', model: 'claude-opus-5-5' })
  let seen
  await h.run('tools/execute', e, async () => { seen = e.arguments })
  assert.deepEqual(seen, { prompt: 'x', ...B })
  const result = { content: [{ type: 'text', text: 'started subagent s1' }] }
  const decision = await h.run('tools/post-execute', e, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.content.length, 2)
  assert.match(decision.content[1].text, /claude-code\/claude-opus-5-5 is not one of the selected models/)
})

test('setModels rejects routes outside the session policy', async () => {
  const h = await harness({}, { policy: [A] })
  const r = await h.handler('setModels', { sessionId: 'root', models: [B] })
  assert.equal(r.ok, false)
  assert.match(r.error.message, /not allowed for this session/)
})

test('without a policy the config list is offered', async () => {
  const h = await harness({ models: [B], defaultModels: [A] })
  const r = await h.handler('listModels', { sessionId: 'root' })
  assert.equal(r.value.source, 'config')
  assert.deepEqual(r.value.available, [B, A])
})

test('strict denies root write tools only', async () => {
  const h = await harness({}, { policy: [A] })
  await h.handler('setEnabled', { sessionId: 'root', enabled: true })
  const allow = async () => ({ kind: 'allow' })
  assert.equal((await h.run('tools/pre-execute', exec(h.root, {}, 'write'), allow)).kind, 'allow', 'strict off')
  await h.handler('setStrict', { sessionId: 'root', strict: true })
  const denied = await h.run('tools/pre-execute', exec(h.root, {}, 'edit'), allow)
  assert.equal(denied.kind, 'deny')
  assert.match(denied.reason, /Delegate this change/)
  assert.equal((await h.run('tools/pre-execute', exec(h.root, {}, 'read'), allow)).kind, 'allow')
  assert.equal((await h.run('tools/pre-execute', exec(h.child, {}, 'write'), allow)).kind, 'allow', 'children are never denied')
  assert.match(h.note().text({ agent: h.root }), /Strict mode is on/)
})

test('children are never rewritten', async () => {
  const h = await harness({}, { policy: [A] })
  await h.handler('setEnabled', { sessionId: 'child', enabled: true })
  const e = exec(h.child, { prompt: 'x' })
  let seen
  await h.run('tools/execute', e, async () => { seen = e.arguments })
  assert.deepEqual(seen, { prompt: 'x' })
})

test('sessions are independent', async () => {
  const h = await harness({}, { policy: [A] })
  await h.handler('setEnabled', { sessionId: 'root', enabled: true })
  const other = await h.handler('status', { sessionId: 'other' })
  assert.equal(other.value.enabled, false)
})

test('bad payloads are refused', async () => {
  const h = await harness()
  assert.equal((await h.handler('setEnabled', { sessionId: 'root', enabled: 'yes' })).ok, false)
  assert.equal((await h.handler('status', {})).ok, false)
  assert.equal((await h.handler('setModels', { sessionId: 'root', models: [{ provider: 'x' }] })).ok, false)
  assert.equal((await h.handler('nope', { sessionId: 'root' })).ok, false)
})
