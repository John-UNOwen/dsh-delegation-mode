// Sends real HTTP requests to lib/rpc-channel.js on a loopback server, to check its transport guards.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { once } from 'node:events'
import { mountRpcChannel } from '../lib/rpc-channel.js'

const CHANNEL = '/ch'
const LIMIT = 65536

/** Serve the channel with `handler` for one test. `answered` collects each status the server set. */
async function serve(t, handler = async () => ({ ok: true, value: 1 }), answered = []) {
  let route
  const scope = {
    effect: (fn) => fn(),
    webServer: { register: (r) => { route = r; return () => {} } },
    connection: { requestRejection: () => undefined },
  }
  mountRpcChannel({ inject: (_names, fn) => fn(scope) }, CHANNEL, handler)
  const server = createServer((req, res) => { void route.handler(req, res).then(() => { answered.push([res.statusCode, req.destroyed]) }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  return server.address().port
}

/** Send one request; `path` goes out unnormalized. Resolves with the status and body text. */
function send(port, { path = `${CHANNEL}/status`, method = 'POST', type = 'application/json', body = '', chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(type === null ? {} : { 'content-type': type }), ...(chunked ? {} : { 'content-length': Buffer.byteLength(body) }) }
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => resolve({ code: res.statusCode, text }))
      res.on('error', reject)
    })
    // The server hangs up after a 413, which can also surface as a write error here.
    req.on('error', (error) => { if (!req.res) reject(error) })
    if (chunked) req.write(body)
    req.end(chunked ? undefined : body)
  })
}

const envelope = (method = 'status') => JSON.stringify({ type: 'client-request', rpcId: 'r', method, payload: {} })

test('a well-formed request is answered, with or without a charset', async (t) => {
  const port = await serve(t)
  for (const type of ['application/json', 'Application/JSON; charset=utf-8']) {
    const r = await send(port, { type, body: envelope() })
    assert.equal(r.code, 200)
    assert.deepEqual(JSON.parse(r.text), { type: 'server-response', rpcId: 'r', result: { ok: true, value: 1 } })
  }
})

test('any other content type is refused with 415', async (t) => {
  const port = await serve(t)
  for (const type of [null, 'text/plain', 'application/x-www-form-urlencoded']) {
    assert.equal((await send(port, { type, body: envelope() })).code, 415)
  }
})

test('a body over the limit gets 413, declared or streamed; one at the limit is read', async (t) => {
  const answered = []
  const port = await serve(t, async () => assert.fail('the handler must not run'), answered)
  for (const chunked of [false, true]) {
    // The server hangs up with the body unread, so the client may get a reset instead of the 413.
    // Check what the server answered, and that it hung up.
    const seen = await send(port, { chunked, body: 'x'.repeat(LIMIT + 1) }).then((r) => r.code, (e) => e.code)
    assert.ok([413, 'ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(seen), String(seen))
    assert.deepEqual(answered.pop(), [413, true])
    assert.deepEqual(await send(port, { chunked, body: 'x'.repeat(LIMIT) }), { code: 400, text: 'body is not JSON' })
  }
})

test('a wrong path or method is not found', async (t) => {
  const port = await serve(t, async () => assert.fail('the handler must not run'))
  for (const path of ['/ch', '/ch/', '/ch/../etc', '/ch/a//b', '/ch/%2e%2e/x', '/ch/a%20b', '/other/status']) {
    assert.equal((await send(port, { path, body: envelope() })).code, 404, path)
  }
  assert.equal((await send(port, { method: 'GET' })).code, 404)
})

test('a client that hangs up aborts the handler\'s signal', async (t) => {
  let started
  const running = new Promise((r) => { started = r })
  let aborted
  const abort = new Promise((r) => { aborted = r })
  const port = await serve(t, (_endpoint, _payload, signal) => new Promise((resolve) => {
    signal.addEventListener('abort', () => { aborted(signal.reason); resolve({ ok: true, value: null }) })
    started()
  }))
  const body = envelope()
  const req = request({ host: '127.0.0.1', port, path: '/ch/status', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': body.length } })
  req.on('error', () => {})
  req.end(body)
  await running
  req.destroy()
  assert.match((await abort).message, /client disconnected/)
})
