import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { createDevices } from '../src/devices.mjs'
import { startHermesServer } from '../src/hermes-server.mjs'

const device = { id: 'phone-1', profiles: ['office'], approvals: true }
const token = 'test-device-token'
const auth = { 'X-Hermes-Session-Token': token }

async function fixture(t, options = {}) {
  const ingress = await startHermesServer({
    host: '127.0.0.1', port: 0,
    authenticate: async (candidate) => candidate === token ? device : null,
    router: { http: async () => undefined, rpc: async () => undefined },
    ...options,
  })
  t.after(() => ingress.close())
  const base = `http://127.0.0.1:${ingress.address.port}`
  return { ingress, base, ws: base.replace('http:', 'ws:') }
}

function wsRejection(url, options) {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url, options)
    client.once('open', () => {
      client.terminate()
      reject(new Error('Unexpected WebSocket upgrade'))
    })
    client.once('unexpected-response', (_request, response) => {
      response.resume()
      resolve(response.statusCode)
    })
    client.once('error', reject)
  })
}

function wsPeer(t, url, options) {
  const socket = new WebSocket(url, options)
  socket.on('error', () => {})
  t.after(() => socket.terminate())
  const queue = []
  let pending
  socket.on('message', (data) => {
    const message = JSON.parse(data.toString())
    if (pending) {
      pending(message)
      pending = undefined
    } else queue.push(message)
  })
  return {
    socket,
    next: () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((resolve) => { pending = resolve }),
    call(id, method, params) { socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })) },
  }
}

test('HTTP discovery exposes only fixed public data, including with no token', async (t) => {
  const { base } = await fixture(t, { instanceId: 'office-host', dshProfile: 'web', adapterVersion: '0.1.1' })
  const publicStatus = await fetch(`${base}/api/status`)
  assert.equal(publicStatus.status, 200)
  assert.deepEqual(await publicStatus.json(), { status: 'ok', hermes_dsh_adapter: true })
  const discovery = await fetch(`${base}/api/auth/providers`)
  assert.deepEqual(await discovery.json(), { providers: [] })
  const privateStatus = await fetch(`${base}/api/status`, { headers: auth })
  const status = await privateStatus.json()
  assert.equal(status.hermes_dsh_adapter, true)
  assert.equal(status.adapter_instance_id, 'office-host')
  assert.equal(status.dsh_profile, 'web')
  assert.equal(status.adapter_version, '0.1.1')
  assert.equal(status.adapter_approvals, true)
  assert.equal(status.gateway_running, true)
  assert.equal(status.auth_required, true)
  assert.equal(status.can_update_hermes, false)
  assert.deepEqual(status.components.dashboard, {
    last_error_at: null, recent_unhandled_errors: 0, selftest: 'unknown', status: 'ok',
  })
  assert.deepEqual(status.disk, { pressure: 'unknown' })
  assert.deepEqual(status.memory, { pressure: 'unknown' })
  assert.deepEqual(status.profiles, ['office'])
  assert.equal((await fetch(`${base}/api/status`, { headers: { 'X-Hermes-Session-Token': 'unknown' } })).status, 401)
  assert.equal((await fetch(`${base}/api/sessions?token=${token}`)).status, 401)
  assert.equal((await fetch(`${base}/api/status`, { method: 'POST' })).status, 401)
})

test('HTTP authenticates before routing and forwards JSON bodies and query parameters', async (t) => {
  const calls = []
  const { base } = await fixture(t, {
    router: {
      async http(call) {
        calls.push(call)
        if (call.path === '/api/fail') throw Object.assign(new Error('No access'), { status: 403 })
        if (call.path === '/api/sessions/shared-id') {
          throw Object.assign(new Error('revision_conflict'), { status: 409, httpDetail: 'revision_conflict' })
        }
        if (call.path === '/api/profiles/active') return { active: call.body.name }
      },
      rpc: async () => undefined,
    },
  })
  const path = '/api/profiles/active?profile=office&mode=1&token=ignored&ticket=ignored'
  assert.equal((await fetch(`${base}${path}`)).status, 401)
  assert.equal(calls.length, 0)
  const result = await fetch(`${base}${path}`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"name":"office"}',
  })
  assert.deepEqual(await result.json(), { active: 'office' })
  assert.equal(calls[0].device, device)
  assert.equal(calls[0].method, 'POST')
  assert.equal(calls[0].query.get('profile'), 'office')
  assert.equal(calls[0].query.get('mode'), '1')
  assert.equal(calls[0].query.has('token'), false)
  assert.equal(calls[0].query.has('ticket'), false)
  assert.equal(calls[0].signal instanceof AbortSignal, true)
  assert.equal((await fetch(`${base}/unknown`, { headers: auth })).status, 404)
  const failure = await fetch(`${base}/api/fail`, { headers: auth })
  assert.equal(failure.status, 403)
  assert.deepEqual(await failure.json(), { error: 'No access' })
  const conflict = await fetch(`${base}/api/sessions/shared-id`, {
    method: 'PATCH', headers: { ...auth, 'Content-Type': 'application/json' }, body: '{"archived":true}',
  })
  assert.equal(conflict.status, 409)
  assert.deepEqual(await conflict.json(), { error: 'revision_conflict', detail: 'revision_conflict' })
})

test('HTTP rejects malformed JSON and bounded declared or streamed bodies', async (t) => {
  let routed = 0
  const { base } = await fixture(t, {
    router: { http: async () => { routed++; return {} }, rpc: async () => undefined },
  })
  const post = { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' } }
  const url = `${base}/api/profiles/active`
  assert.equal((await fetch(url, { ...post, body: '{' })).status, 400)
  function requestStatus(options, write) {
    return new Promise((resolve, reject) => {
      const outgoing = request(url, options, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      outgoing.on('error', reject)
      write(outgoing)
    })
  }
  const limit = 1024 * 1024
  const declared = { ...post, headers: { ...post.headers, 'Content-Length': limit + 1 } }
  assert.equal(await requestStatus(declared, (outgoing) => outgoing.end()), 413)
  assert.equal(await requestStatus(post, (outgoing) => {
    outgoing.write(Buffer.alloc(limit, 32))
    outgoing.end(' ')
  }), 413)
  assert.equal(routed, 0)
})

test('browser origins require an exact local or configured public origin', async (t) => {
  const { base, ws } = await fixture(t, { publicUrl: 'https://office.example.com' })
  for (const origin of ['null', 'http://office.example.com', 'https://office.example.com.evil.test', 'https://office.example.com/path']) {
    assert.equal((await fetch(`${base}/api/status`, { headers: { Origin: origin } })).status, 403)
  }
  assert.equal((await fetch(`${base}/api/status`, { headers: { Origin: base } })).status, 200)
  assert.equal((await fetch(`${base}/api/status`, { headers: { Origin: 'https://office.example.com' } })).status, 200)
  assert.equal(await wsRejection(`${ws}/api/ws?token=${token}`, { origin: 'https://other.example.com' }), 403)
  const allowed = wsPeer(t, `${ws}/api/ws?token=${token}`, { origin: 'https://office.example.com' })
  assert.equal((await allowed.next()).params.type, 'gateway.ready')
})

test('WebSocket requires token and serves APK handshake and JSON-RPC at the authorized seam', async (t) => {
  const calls = []
  const { ws } = await fixture(t, {
    instanceId: 'office-host', dshProfile: 'web', adapterVersion: '0.1.1',
    router: {
      http: async () => undefined,
      async rpc(call) {
        calls.push(call)
        if (call.method === 'session.resume') {
          call.connection.emit({ type: 'test.event', session_id: 'session-1', payload: { running: true } })
          return { running: false }
        }
        if (call.method === 'session.fail') throw Object.assign(new Error('Not available'), { rpcCode: -32042 })
      },
    },
  })
  assert.equal(await wsRejection(`${ws}/api/ws`), 401)
  assert.equal(await wsRejection(`${ws}/api/ws?token=wrong`), 401)
  assert.equal(await wsRejection(`${ws}/api/ws?token=${token}&token=wrong`), 401)
  assert.equal(await wsRejection(`${ws}/other?token=${token}`), 404)
  const peer = wsPeer(t, `${ws}/api/ws?token=${token}`)
  const ready = await peer.next()
  assert.deepEqual(ready, { jsonrpc: '2.0', method: 'event', params: {
    type: 'gateway.ready', payload: {
      skin: { name: 'default' }, change_events: true, replay_epoch: ready.params.payload.replay_epoch,
      heartbeat: true, session_authority: true, adapter_instance_id: 'office-host', dsh_profile: 'web', adapter_version: '0.1.1',
    },
  } })
  assert.ok(ready.params.payload.replay_epoch)

  peer.call(1, 'client.capabilities', { server_requests: true })
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 1, result: { server_requests: [] } })
  peer.call(2, 'runtime.describe')
  const runtime = await peer.next()
  assert.equal(runtime.result.instance_id, 'office-host')
  assert.equal(runtime.result.profile_id, 'office')
  assert.equal(typeof runtime.result.authority_epoch, 'number')
  assert.ok(Array.isArray(runtime.result.session_create.parameters))
  peer.call(3, 'gateway.ping')
  assert.deepEqual((await peer.next()).result, { pong: true })
  peer.call('resume', 'session.resume', { session_id: 'session-1', profile: 'office' })
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', method: 'event', params: {
    type: 'test.event', session_id: 'session-1', payload: { running: true },
  } })
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 'resume', result: { running: false } })
  const resume = calls.find((call) => call.method === 'session.resume')
  assert.equal(resume.device.id, device.id)
  assert.equal(resume.params.profile, 'office')
  assert.equal(resume.params.session_id, 'session-1')
  assert.equal(resume.connection.replayEpoch, ready.params.payload.replay_epoch)
  assert.equal(resume.connection.signal, resume.signal)
  peer.call(4, 'session.fail')
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 4, error: { code: -32042, message: 'Not available' } })
  peer.call(5, 'unsupported')
  assert.equal((await peer.next()).error.code, -32601)
})

test('RPC afterReply releases events after replies and failures and also settles without a reply', { timeout: 3000 }, async (t) => {
  const slow = Promise.withResolvers()
  const beforeAbort = Promise.withResolvers()
  const afterAbort = Promise.withResolvers()
  const { ws } = await fixture(t, {
    router: {
      http: async () => undefined,
      async rpc({ method, connection, afterReply }) {
        assert.ok(afterReply instanceof Promise)
        if (method === 'slow') {
          void afterReply.then(afterAbort.resolve)
          beforeAbort.resolve()
          return slow.promise
        }
        void afterReply.then(() => connection.emit({ type: method }))
        if (method === 'failure') throw Object.assign(new Error('Unavailable'), { rpcCode: -32042 })
        return { ok: true }
      },
    },
  })
  const peer = wsPeer(t, `${ws}/api/ws?token=${token}`)
  await peer.next()
  peer.call(1, 'success')
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 1, result: { ok: true } })
  assert.equal((await peer.next()).params.type, 'success')
  peer.call(2, 'failure')
  assert.deepEqual(await peer.next(), { jsonrpc: '2.0', id: 2, error: { code: -32042, message: 'Unavailable' } })
  assert.equal((await peer.next()).params.type, 'failure')
  peer.call(undefined, 'notification')
  assert.equal((await peer.next()).params.type, 'notification')
  peer.call(3, 'slow')
  await beforeAbort.promise
  peer.socket.close()
  await afterAbort.promise
  slow.resolve({ ok: true })
})

test('WebSocket errors are contained and oversized frames close the connection', async (t) => {
  const { ws } = await fixture(t)
  const peer = wsPeer(t, `${ws}/api/ws?token=${token}`)
  await peer.next()
  peer.socket.send('{')
  assert.equal((await peer.next()).error.code, -32700)
  peer.socket.send('{"method":"ping"}')
  assert.equal((await peer.next()).error.code, -32600)
  peer.call(1, 'ping', 1)
  assert.equal((await peer.next()).error.code, -32602)
  const close = once(peer.socket, 'close')
  peer.socket.send('a'.repeat(1024 * 1024 + 1))
  assert.equal((await close)[0], 1009)
})

test('disconnect cancels active WS and HTTP work and close is idempotent', async (t) => {
  let rpcStarted
  let httpStarted
  const rpcSignal = new Promise((resolve) => { rpcStarted = resolve })
  const httpSignal = new Promise((resolve) => { httpStarted = resolve })
  function waitUntilAbort(signal) {
    return new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  }
  const { ingress, base, ws } = await fixture(t, {
    router: {
      async http({ signal }) { httpStarted(signal); await waitUntilAbort(signal); return {} },
      async rpc({ signal }) { rpcStarted(signal); await waitUntilAbort(signal); return {} },
    },
  })
  const peer = wsPeer(t, `${ws}/api/ws?token=${token}`)
  await peer.next()
  peer.call(1, 'session.resume')
  const pendingHttp = fetch(`${base}/api/sessions`, { headers: auth }).then(() => false, () => true)
  const [pendingRpcSignal, pendingHttpSignal] = await Promise.all([rpcSignal, httpSignal])
  const wsClose = once(peer.socket, 'close')
  ingress.disconnect(device.id)
  assert.equal(pendingRpcSignal.aborted, true)
  assert.equal(pendingHttpSignal.aborted, true)
  assert.equal((await wsClose)[0], 1008)
  assert.equal(await pendingHttp, true)
  const closed = ingress.close()
  assert.equal(ingress.close(), closed)
  await closed
})

test('stale authentication cannot finish after its device is disconnected', async (t) => {
  let proceed
  let started
  const checking = new Promise((resolve) => { started = resolve })
  const { ingress, ws } = await fixture(t, {
    async authenticate() {
      started()
      return new Promise((resolve) => { proceed = resolve })
    },
  })
  const rejection = wsRejection(`${ws}/api/ws?token=${token}`)
  await checking
  ingress.disconnect(device.id)
  proceed(device)
  assert.equal(await rejection, 401)
})

test('a rotation cutoff cancels only HTTP and WS work authenticated before the new credential', { timeout: 3000 }, async (t) => {
  const before = 'A'.repeat(43)
  const after = 'B'.repeat(43)
  let credential = before
  const devices = createDevices({
    devices: [{ ...device, credentialRef: 'phone-ref' }], resolveCredential: () => credential,
  })
  const started = { old: Promise.withResolvers(), fresh: Promise.withResolvers() }
  const releaseHttp = Promise.withResolvers()
  const { ingress, base, ws } = await fixture(t, {
    authenticate: devices.authenticate,
    router: {
      rpc: async () => undefined,
      async http({ query, signal }) {
        started[query.get('client')].resolve(signal)
        await releaseHttp.promise
        return { ok: true }
      },
    },
  })
  const oldPeer = wsPeer(t, `${ws}/api/ws?token=${before}`)
  await oldPeer.next()
  const oldHttp = fetch(`${base}/api/sessions?client=old`, {
    headers: { 'X-Hermes-Session-Token': before },
  }).then(() => false, () => true)
  const oldSignal = await started.old.promise
  credential = after
  const newPeer = wsPeer(t, `${ws}/api/ws?token=${after}`)
  await newPeer.next()
  const newHttp = fetch(`${base}/api/sessions?client=fresh`, { headers: { 'X-Hermes-Session-Token': after } })
  const newSignal = await started.fresh.promise
  const oldClosed = once(oldPeer.socket, 'close')
  for (const { deviceId, cutoff } of await devices.changed()) ingress.disconnect(deviceId, cutoff)
  assert.equal(oldSignal.aborted, true)
  assert.equal(newSignal.aborted, false)
  releaseHttp.resolve()
  assert.equal((await oldClosed)[0], 1008)
  assert.equal(await oldHttp, true)
  assert.deepEqual(await (await newHttp).json(), { ok: true })
  newPeer.call(1, 'ping')
  assert.deepEqual((await newPeer.next()).result, { pong: true })
})

test('a new generation can authenticate while a stale lookup is pending after revocation and re-enable', { timeout: 3000 }, async (t) => {
  const original = 'A'.repeat(43)
  let credential = original
  const devices = createDevices({
    devices: [{ ...device, credentialRef: 'phone-ref' }], resolveCredential: () => credential,
  })
  const staleLookup = Promise.withResolvers()
  const freshLookup = Promise.withResolvers()
  const releaseLookup = Promise.withResolvers()
  let lookups = 0
  const { ingress, base, ws } = await fixture(t, {
    async authenticate(candidate) {
      const lookup = [staleLookup, freshLookup][lookups++]
      const authenticated = await devices.authenticate(candidate)
      lookup.resolve()
      await releaseLookup.promise
      return authenticated
    },
  })
  const stale = fetch(`${base}/api/status`, { headers: { 'X-Hermes-Session-Token': original } })
  await staleLookup.promise
  credential = undefined
  const [revoked] = await devices.changed()
  ingress.disconnect(revoked.deviceId, revoked.cutoff)
  credential = original
  const fresh = wsPeer(t, `${ws}/api/ws?token=${original}`)
  await freshLookup.promise
  const [reenabled] = await devices.changed()
  assert.ok(reenabled.cutoff > revoked.cutoff)
  ingress.disconnect(reenabled.deviceId, reenabled.cutoff)
  ingress.disconnect(revoked.deviceId, revoked.cutoff)
  releaseLookup.resolve()
  assert.equal((await stale).status, 401)
  assert.equal((await fresh.next()).params.type, 'gateway.ready')
})

function relayHeaders(sessionToken, context) {
  return {
    'X-Hermes-Session-Token': sessionToken,
    'X-Hermes-Relay-Context': Buffer.from(JSON.stringify(context)).toString('base64url'),
  }
}

test('trusted HTTP and WS relay contexts preserve separate identities and narrow credential grants', { timeout: 3000 }, async (t) => {
  const workspaceAccess = { office: ['visible', 'extra'] }
  const principals = [
    { ...device, id: 'bridge-a', relay: true, approvals: false, modelManagement: true, workspaceAccess },
    { ...device, id: 'bridge-b', relay: true },
    device,
  ]
  const [bridgeA, bridgeB, direct] = ['A'.repeat(43), 'B'.repeat(43), 'C'.repeat(43)]
  const credentials = [bridgeA, bridgeB, direct]
  const devices = createDevices({
    devices: principals.map((principal, index) => ({ ...principal, credentialRef: String(index) })),
    resolveCredential: (ref) => credentials[Number(ref)],
  })
  const routed = ({ device }) => device
  const { ingress, base, ws } = await fixture(t, {
    authenticate: devices.authenticate, router: { rpc: routed, http: routed },
  })
  const context = { id: device.id, approvals: true, modelManagement: false, workspaceIds: ['visible'] }
  const forwardedA = relayHeaders(bridgeA, context)
  const forwardedB = relayHeaders(bridgeB, context)
  const rawStatus = await (await fetch(`${base}/api/status`, { headers: { 'X-Hermes-Session-Token': bridgeA } })).json()
  assert.equal(rawStatus.adapter_relay, true)
  assert.equal(rawStatus.adapter_approvals, false)
  assert.equal(rawStatus.adapter_model_management, true)
  assert.ok(!Object.hasOwn(rawStatus, 'generation'))
  const scopedStatus = await (await fetch(`${base}/api/status`, { headers: forwardedA })).json()
  assert.equal(scopedStatus.adapter_relay, true)
  assert.equal(scopedStatus.adapter_approvals, false)
  assert.equal(scopedStatus.adapter_model_management, false)
  const throughA = await (await fetch(`${base}/api/profiles`, { headers: forwardedA })).json()
  const throughB = await (await fetch(`${base}/api/profiles`, { headers: forwardedB })).json()
  const otherPhone = await (await fetch(`${base}/api/profiles`, {
    headers: relayHeaders(bridgeA, { ...context, id: 'another-phone', workspaceIds: [] }),
  })).json()
  assert.equal(new Set([throughA.id, throughB.id, otherPhone.id, device.id]).size, 4)
  assert.deepEqual(throughA.workspaceAccess, workspaceAccess)
  assert.deepEqual(throughA.workspaceIds, ['visible'])
  assert.deepEqual(otherPhone.workspaceIds, [])
  assert.equal(throughA.approvals, false)
  assert.equal(throughA.modelManagement, false)
  assert.equal(throughA.relay, true)
  assert.equal(Object.hasOwn(throughA, 'generation'), false)

  const peer = wsPeer(t, `${ws}/api/ws`, { headers: forwardedA })
  const ready = (await peer.next()).params.payload
  assert.equal(ready.adapter_relay, true)
  assert.equal(ready.adapter_approvals, false)
  assert.equal(ready.adapter_model_management, false)
  peer.call(1, 'custom.method')
  assert.deepEqual((await peer.next()).result, throughA)
  const closed = once(peer.socket, 'close')
  credentials[0] = 'D'.repeat(43)
  const rotated = await fetch(`${base}/api/profiles`, { headers: relayHeaders(credentials[0], context) })
  assert.deepEqual(await rotated.json(), throughA)
  for (const { deviceId, cutoff } of await devices.changed()) ingress.disconnect(deviceId, cutoff)
  assert.equal((await closed)[0], 1008)

  const directStatus = await (await fetch(`${base}/api/status`, { headers: { 'X-Hermes-Session-Token': direct } })).json()
  assert.equal(Object.hasOwn(directStatus, 'adapter_relay'), false)
  const forged = relayHeaders(direct, context)
  assert.equal((await fetch(`${base}/api/profiles`, { headers: forged })).status, 403)
  assert.equal(await wsRejection(`${ws}/api/ws`, { headers: forged }), 403)
})

test('relay transport refuses invalid and oversized context before routing', async (t) => {
  let routed = 0
  const { base, ws } = await fixture(t, {
    authenticate: async () => ({ ...device, relay: true }),
    router: { rpc: async () => { routed++ }, http: async () => { routed++ } },
  })
  const context = { id: device.id, approvals: false, modelManagement: false }
  for (const headers of [
    relayHeaders(token, { ...context, approvals: 'false' }),
    relayHeaders(token, { ...context, workspaceIds: { office: ['other'] } }),
    relayHeaders(token, { ...context, workspaceIds: ['x'.repeat(257)] }),
    relayHeaders(token, { ...context, workspaceIds: Array(129).fill('other') }),
    relayHeaders(token, { ...context, id: 'x'.repeat(1025) }),
    relayHeaders(token, { ...context, id: 'phone\u0000id' }),
    relayHeaders(token, { ...context, profiles: ['unsupported'] }),
    { ...auth, 'X-Hermes-Relay-Context': 'A'.repeat(8193) },
    { ...auth, 'X-Hermes-Relay-Context': 'a,b' },
    { ...auth, 'X-Hermes-Relay-Context': '_w' },
  ]) {
    assert.equal((await fetch(`${base}/api/profiles`, { headers })).status, 400)
  }
  assert.equal(await wsRejection(`${ws}/api/ws`, { headers: relayHeaders(token, { ...context, id: '' }) }), 400)
  assert.equal(routed, 0)
})

test('non-loopback bind is rejected', async () => {
  await assert.rejects(startHermesServer({ host: '0.0.0.0', port: 0 }), /loopback/)
})
