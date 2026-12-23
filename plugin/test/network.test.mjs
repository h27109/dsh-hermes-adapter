import assert from 'node:assert/strict'
import { networkInterfaces } from 'node:os'
import { test } from 'node:test'
import { WebSocket } from 'ws'
import { Config } from '../index.mjs'
import { startHermesServer } from '../src/hermes-server.mjs'
import { matchesNetworkOrigin, resolveNetwork } from '../src/network.mjs'

function parseConfig(input = {}) {
  const config = Config(input)
  return resolveNetwork({ ...config.listen, networkMode: config.networkMode, publicUrl: config.publicUrl })
}

test('configuration preserves the default and the existing loopback publicUrl deployment', () => {
  assert.deepEqual(parseConfig(), { mode: 'loopback', host: '127.0.0.1', port: 9132, origin: undefined })
  assert.deepEqual(parseConfig({ publicUrl: 'https://office.example.com' }), {
    mode: 'proxy', host: '127.0.0.1', port: 9132, origin: 'https://office.example.com',
  })
  assert.deepEqual(parseConfig({ networkMode: 'proxy', listen: { host: 'localhost', port: 8123 }, publicUrl: 'https://office.example.com:8443/' }), {
    mode: 'proxy', host: '127.0.0.1', port: 8123, origin: 'https://office.example.com:8443',
  })
})

test('direct modes support exact private IPv4 and IPv6 addresses and configurable ports', () => {
  for (const [mode, addresses] of [
    ['lan', ['10.0.1.2', '192.168.10.5', '172.31.0.1', 'fd00::1234']],
    ['tailscale', ['100.64.0.1', '100.127.255.254', 'fd7a:115c:a1e0::1234']],
  ]) {
    for (const host of addresses) {
      assert.deepEqual(parseConfig({ networkMode: mode, listen: { host, port: 9900 } }), {
        mode, host, port: 9900, origin: undefined,
      })
    }
  }
  assert.equal(parseConfig({ networkMode: 'tailscale', listen: { host: '100.84.0.12' }, publicUrl: 'http://host.example.ts.net:9132' }).origin,
    'http://host.example.ts.net:9132')
})

test('invalid scopes, wildcard bindings and mismatched public origins fail before listening', () => {
  for (const input of [
    { networkMode: 'loopback', host: '192.168.0.1' },
    { networkMode: 'proxy', host: '0.0.0.0', publicUrl: 'https://office.example.com' },
    { networkMode: 'proxy' },
    { networkMode: 'loopback', publicUrl: 'https://office.example.com' },
    { networkMode: 'lan', host: '0.0.0.0' },
    { networkMode: 'lan', host: '::' },
    { networkMode: 'lan', host: '8.8.8.8' },
    { networkMode: 'lan', host: '100.80.1.1' },
    { networkMode: 'lan', host: 'fd7a:115c:a1e0::1234' },
    { networkMode: 'tailscale', host: '192.168.0.1' },
    { networkMode: 'tailscale', host: '100.128.0.1' },
    { networkMode: 'tailscale', host: '100.90.1.1', publicUrl: 'https://example.com' },
    { publicUrl: 'https://user:password@example.com' },
    { publicUrl: 'https://example.com/api' },
    { publicUrl: 'https://example.com/?token=example' },
    { port: 65536 },
    { networkMode: 'unknown' },
  ]) assert.throws(() => resolveNetwork(input), TypeError, JSON.stringify(input))
})

test('Origin enforcement checks the bound address and exact configured network origin', () => {
  const proxy = resolveNetwork({ networkMode: 'proxy', publicUrl: 'https://office.example.com' })
  const loopback = { address: '127.0.0.1', port: 9132, family: 'IPv4' }
  const tail = resolveNetwork({ networkMode: 'tailscale', host: 'fd7a:115c:a1e0::1', publicUrl: 'http://host.example.ts.net:9132' })
  const tailAddress = { address: 'fd7a:115c:a1e0:0:0:0:0:1', port: 9132, family: 'IPv6' }
  const allowed = (network, address, origin, host) => matchesNetworkOrigin({ headers: { origin, host } }, address, network)
  assert.ok(allowed(proxy, loopback, undefined, 'office.example.com'))
  assert.ok(allowed(proxy, loopback, 'https://office.example.com', 'office.example.com'))
  assert.ok(allowed(proxy, loopback, 'https://office.example.com', '127.0.0.1:9132'))
  assert.equal(allowed(proxy, loopback, 'https://evil.example.com', '127.0.0.1:9132'), false)
  assert.ok(allowed(tail, tailAddress, 'http://[fd7a:115c:a1e0::1]:9132', '[fd7a:115c:a1e0::1]:9132'))
  assert.ok(allowed(tail, tailAddress, 'http://host.example.ts.net:9132', 'host.example.ts.net:9132'))
  assert.equal(allowed(tail, tailAddress, 'http://localhost:9132', 'localhost:9132'), false)
  assert.equal(allowed(tail, tailAddress, 'http://host.example.ts.net.evil:9132', 'host.example.ts.net.evil:9132'), false)
})

for (const mode of ['lan', 'tailscale']) {
  test(`${mode} listener authenticates HTTP and WebSocket on an installed IPv4 interface`, { timeout: 6000 }, async t => {
    const host = Object.values(networkInterfaces()).flat().find(address => {
      if (address.internal || address.family !== 'IPv4') return false
      try { resolveNetwork({ networkMode: mode, host: address.address }); return true } catch { return false }
    })?.address
    if (!host) return t.skip(`No ${mode} IPv4 interface available`)
    const adapter = await startHermesServer({
      networkMode: mode, host, port: 0,
      authenticate: token => token === 'network-test-token' ? { id: 'fixture' } : undefined,
      router: { http: () => ({ sessions: [] }), rpc: () => undefined },
    })
    t.after(() => adapter.close())
    assert.equal(adapter.address.address, host)
    const origin = `http://${host}:${adapter.address.port}`
    const response = (headers = {}) => fetch(`${origin}/api/sessions`, { headers, signal: AbortSignal.timeout(2500) })
    assert.equal((await response()).status, 401)
    assert.equal((await response({ 'X-Hermes-Session-Token': 'network-test-token', Origin: origin })).status, 200)
    assert.equal((await response({ 'X-Hermes-Session-Token': 'network-test-token', Origin: 'https://evil.example.org' })).status, 403)
    const socket = new WebSocket(`${origin.replace('http:', 'ws:')}/api/ws?token=network-test-token`, { origin, handshakeTimeout: 2500 })
    try {
      const ready = await new Promise((resolve, reject) => {
        socket.once('message', data => resolve(JSON.parse(data.toString())))
        socket.once('error', reject)
      })
      assert.equal(ready.params.type, 'gateway.ready')
    } finally { socket.terminate() }
  })
}
