import assert from 'node:assert/strict'
import test from 'node:test'
import { createProviders } from '../src/providers.mjs'

function fixture({ profiles = {}, credentialInfo = {}, account = 'credential-stored', blockedRefs = [], onCall } = {}) {
  const profile = (apiKeyEnv, baseURL = 'https://gateway.example/v1', api = 'openai-completions') => ({
    ...(apiKeyEnv ? { apiKeyEnv } : {}), baseURL, api, models: [{ id: 'model', reasoningEfforts: { high: 'high' } }],
    headers: { 'x-secret': 'UNRELATED_HEADER_VALUE' },
  })
  const value = { providers: {
    gateway: profile('GATEWAY_API_KEY'), 'gateway-alt': profile('GATEWAY_API_KEY', 'https://other.example/v1'),
    catalog: profile('CATALOG_API_KEY'), fresh: profile(), native: profile(), protected: profile('ADAPTER_TOKEN'),
    'oauth-route': profile(), ...profiles,
  } }
  const namespace = { ns: 'llm-pi-ai', value, revision: 7, base: {}, user: {} }
  const deepseek = { ns: 'llm-deepseek', value: { apiKeyEnv: 'DEEPSEEK_API_KEY' }, revision: 1 }
  const providerEntry = provider => ({ provider, displayName: provider.toUpperCase(), settingsNs: namespace.ns,
    settingsPath: ['providers', provider], declared: !['catalog', 'native', 'oauth-route', 'unused'].includes(provider),
    ...provider === 'native' ? { nativeAuth: { env: ['NATIVE_API_KEY', 'NATIVE_BASE_URL'] }, baseURLEnv: ['NATIVE_BASE_URL'] } : {},
    ...provider === 'oauth-route' ? { nativeAuth: { env: [], oauth: true } } : {},
  })
  const entries = [...Object.keys(value.providers), 'unused'].map(providerEntry).concat([
    { provider: 'deepseek-official', displayName: 'DeepSeek', settingsNs: deepseek.ns, settingsPath: [] },
    { provider: 'deepseek-account', displayName: 'DeepSeek Account', settingsNs: 'llm-deepseek-account', settingsPath: [] },
  ])
  const creds = new Map(Object.entries({
    GATEWAY_API_KEY: { configured: true, writable: true, source: 'file', masked: 'SECRET_FIXTURE_VALUE' },
    CATALOG_API_KEY: { configured: true, writable: true, source: 'env' },
    ADAPTER_TOKEN: { configured: true, writable: true, source: 'file', masked: 'ADAPTER_SECRET_VALUE' },
    ...credentialInfo,
  }))
  const calls = []
  const dsh = {
    listAuthorizations: () => [{ key: 'llm-pi-ai/oauth-route', methods: [{ id: 'oauth' }] }, { key: 'llm-pi-ai/unused', methods: [{ id: 'oauth' }] }],
    describeCredentialRecord: async key => { assert.equal(key, 'llm-pi-ai/oauth-route'); return { configured: true, kind: 'grant', payload: 'OAUTH_SECRET_FIXTURE' } },
    async call(ns, method, args) {
      calls.push({ ns, method, args: structuredClone(args) })
      const custom = await onCall?.({ ns, method, args, creds, namespace, value })
      if (custom !== undefined) return custom
      if (ns === 'llm' && method === 'listProviders') return entries.filter(entry => entry.provider !== 'unused').map(entry => ({ id: entry.provider, name: entry.displayName }))
      if (ns === 'llm' && method === 'listConfigurableProviders') return entries
      if (ns === 'settings' && method === 'describe') return { writable: true, namespaces: [namespace, deepseek] }
      if (ns === 'credentials' && method === 'describe') return Object.fromEntries(args.refs.map(ref => [ref, creds.get(ref) ?? { configured: false, writable: true }]))
      if (ns === 'credentials' && method === 'set') { creds.set(args.ref, { configured: true, writable: true, source: 'file' }); return }
      if (ns === 'credentials' && method === 'unset') { creds.delete(args.ref); return }
      if (ns === 'settings' && method === 'mutate') {
        assert.equal(args.expectedRevision, namespace.revision)
        for (const op of args.ops) {
          assert.equal(op.path[0], 'providers')
          assert.equal(op.path[2], 'apiKeyEnv')
          if (op.op === 'set') value.providers[op.path[1]].apiKeyEnv = op.value
          else delete value.providers[op.path[1]].apiKeyEnv
        }
        namespace.revision++
        return structuredClone(namespace)
      }
      if (ns === 'llm' && method === 'discoverModels') return [{ id: 'network-model' }]
      if (ns === 'account' && method === 'getState') return { status: account, attempt: { secret: 'ACCOUNT_SECRET_FIXTURE' } }
      assert.fail(`Unexpected DSH call ${ns}.${method}`)
    },
  }
  const providers = createProviders({ dsh, blockedRefs: ['ADAPTER_TOKEN', ...blockedRefs] })
  const request = (method, path, body, modelManagement = true) => providers.http({ method, path, body, device: { modelManagement }, signal: new AbortController().signal })
  return { request, calls, value, namespace, creds }
}

test('native env directory describes only configured provider references and one shared credential', async () => {
  const { request, calls } = fixture()
  const rows = await request('GET', '/api/env', undefined, false)
  assert.deepEqual(Object.keys(rows).sort(), ['CATALOG_API_KEY', 'DEEPSEEK_API_KEY', 'FRESH_API_KEY', 'GATEWAY_API_KEY', 'NATIVE_API_KEY'])
  const shared = rows.GATEWAY_API_KEY
  assert.equal(shared.is_set, true)
  assert.equal(shared.redacted_value, '••••••••')
  assert.equal(shared.is_password, true)
  assert.equal(shared.category, 'provider')
  assert.equal(shared.provider_primary, true)
  assert.equal(shared.channel_managed, false)
  assert.deepEqual(shared.provider_profiles.map(row => row.provider), ['gateway', 'gateway-alt'])
  assert.ok(shared.provider_profiles.every(row => row.description.includes('gateway-alt') && row.description.includes('Changes affect all')))
  assert.equal(rows.FRESH_API_KEY.is_set, false)
  assert.equal(rows.CATALOG_API_KEY.is_set, true)
  assert.equal(rows.CATALOG_API_KEY.redacted_value, '••••••••')
  assert.match(rows.CATALOG_API_KEY.description, /environment/)
  assert.equal(rows.DEEPSEEK_API_KEY.url, null)
  assert.equal(rows.DEEPSEEK_API_KEY.redacted_value, null)
  assert.ok(!/SECRET|ADAPTER_TOKEN|UNRELATED_HEADER/.test(JSON.stringify(rows)))
  assert.ok(calls.filter(call => call.ns === 'credentials').every(call => !call.args.refs.includes('ADAPTER_TOKEN')))
})

test('native OAuth rows use actual stored credential status and external management', async () => {
  const { request, calls } = fixture()
  const view = await request('GET', '/api/providers/oauth', undefined, false)
  assert.deepEqual(view.providers.map(row => row.id), ['deepseek-account', 'oauth-route'])
  assert.ok(view.providers.every(row => row.status.logged_in === true && row.disconnectable === false && row.flow === 'external'))
  assert.ok(!JSON.stringify(view).includes('SECRET_FIXTURE'))
  assert.ok(calls.some(call => call.ns === 'account' && call.method === 'getState'))
  await assert.rejects(request('POST', '/api/providers/oauth/oauth-route/start'), { status: 501 })
  await assert.rejects(request('DELETE', '/api/providers/oauth/oauth-route'), { status: 501 })
  await assert.rejects(request('GET', '/api/providers/oauth/oauth-route/poll/123'), { status: 501 })
  const signedOut = await fixture({ account: 'signed-out' }).request('GET', '/api/providers/oauth')
  assert.equal(signedOut.providers[0].status.logged_in, false)
})

test('read-only and unknown refs cannot write, probe or reveal secrets', async () => {
  const { request, calls } = fixture()
  for (const [method, path] of [['PUT', '/api/env'], ['DELETE', '/api/env'], ['POST', '/api/providers/validate']]) {
    await assert.rejects(request(method, path, { key: 'GATEWAY_API_KEY', value: 'new-key' }, false), { status: 403 })
    for (const key of ['ADAPTER_TOKEN', 'ARBITRARY_ENV', 'constructor', '__proto__', 'UNUSED_API_KEY']) {
      await assert.rejects(request(method, path, { key, value: 'new-key' }), { status: 404 })
    }
  }
  await assert.rejects(request('POST', '/api/env/reveal', { key: 'GATEWAY_API_KEY' }), { status: 403 })
  assert.equal(await request('GET', '/api/unknown'), undefined)
  assert.equal(await request('PATCH', '/api/env'), undefined)
  assert.ok(!calls.some(call => ['set', 'unset', 'mutate', 'discoverModels'].includes(call.method)))
})

test('existing and shared credentials are saved and removed through the exact reference', async () => {
  const { request, calls, value } = fixture()
  assert.deepEqual(await request('PUT', '/api/env', { key: 'GATEWAY_API_KEY', value: 'replacement-key' }),
    { key: 'GATEWAY_API_KEY', ok: true, config_updates: [] })
  assert.deepEqual(calls.filter(call => call.method === 'set'), [{ ns: 'credentials', method: 'set', args: { ref: 'GATEWAY_API_KEY', value: 'replacement-key' } }])
  const removed = await request('DELETE', '/api/env', { key: 'GATEWAY_API_KEY' })
  assert.deepEqual(removed, { key: 'GATEWAY_API_KEY', ok: true, found: true, removed: true,
    config_scrubbed: [], pool_pruned: [], providers: ['gateway', 'gateway-alt'] })
  assert.equal((await request('GET', '/api/env')).GATEWAY_API_KEY.is_set, false)
  assert.equal(value.providers.gateway.apiKeyEnv, 'GATEWAY_API_KEY')
  assert.equal(value.providers['gateway-alt'].apiKeyEnv, 'GATEWAY_API_KEY')
  assert.ok(!calls.some(call => call.method === 'mutate'))
  await assert.rejects(request('DELETE', '/api/env', { key: 'CATALOG_API_KEY' }), { status: 409 })
})

test('a keyless provider gains only a revision-fenced credential reference', async () => {
  const { request, calls, value } = fixture()
  const before = structuredClone(value.providers.fresh)
  const saved = await request('PUT', '/api/env', { key: 'FRESH_API_KEY', value: 'new-key' })
  assert.equal(saved.ok, true)
  assert.deepEqual(calls.find(call => call.method === 'mutate').args, { ns: 'llm-pi-ai',
    ops: [{ op: 'set', path: ['providers', 'fresh', 'apiKeyEnv'], value: 'FRESH_API_KEY' }], expectedRevision: 7 })
  assert.deepEqual(value.providers.fresh, { ...before, apiKeyEnv: 'FRESH_API_KEY' })
  assert.equal((await request('GET', '/api/env')).FRESH_API_KEY.is_set, true)
  const conflict = fixture({ credentialInfo: { FRESH_API_KEY: { configured: true, writable: true, source: 'file' } } })
  await assert.rejects(conflict.request('PUT', '/api/env', { key: 'FRESH_API_KEY', value: 'new-key' }), { status: 409 })
  assert.ok(!conflict.calls.some(call => ['set', 'mutate'].includes(call.method)))
})

test('new binding is reverted on confirmed failure and no write is attempted after a settings conflict', async () => {
  const failed = fixture({ onCall({ method }) { if (method === 'set') throw new Error('secret should not leave host') } })
  await assert.rejects(failed.request('PUT', '/api/env', { key: 'FRESH_API_KEY', value: 'new-key' }), error => error.status === 502 && !error.message.includes('secret'))
  assert.equal(failed.value.providers.fresh.apiKeyEnv, undefined)
  assert.deepEqual(failed.calls.filter(call => call.method === 'mutate').map(call => call.args.expectedRevision), [7, 8])
  const conflict = fixture({ onCall({ method }) { if (method === 'mutate') throw Object.assign(new Error('secret diagnostic'), { code: 'settings/conflict' }) } })
  await assert.rejects(conflict.request('PUT', '/api/env', { key: 'FRESH_API_KEY', value: 'new-key' }), { status: 409 })
  assert.ok(!conflict.calls.some(call => call.method === 'set'))
})

test('validation probes only actual configured custom endpoints and never presents static catalogs as validation', async () => {
  const { request, calls } = fixture()
  const validated = await request('POST', '/api/providers/validate', { key: 'GATEWAY_API_KEY', value: 'candidate-key', base_url: 'https://attacker.invalid' })
  assert.equal(validated.ok, true)
  assert.equal(validated.reachable, true)
  assert.ok(!JSON.stringify(validated).includes('candidate-key'))
  const probes = calls.filter(call => call.method === 'discoverModels')
  assert.deepEqual(probes.map(call => call.args.request), [
    { provider: 'gateway', baseURL: 'https://gateway.example/v1', api: 'openai-completions', apiKey: 'candidate-key' },
    { provider: 'gateway-alt', baseURL: 'https://other.example/v1', api: 'openai-completions', apiKey: 'candidate-key' },
  ])
  const unverified = await request('POST', '/api/providers/validate', { key: 'CATALOG_API_KEY', value: 'candidate-key' })
  assert.equal(unverified.ok, false)
  assert.equal(unverified.reachable, false)
  assert.equal(calls.filter(call => call.method === 'discoverModels').length, 2)
  const rejected = fixture({ onCall({ method }) { if (method === 'discoverModels') throw new Error('https://secret.invalid answered 401; check the API key') } })
  const denied = await rejected.request('POST', '/api/providers/validate', { key: 'GATEWAY_API_KEY', value: 'candidate-key' })
  assert.equal(denied.ok, false)
  assert.equal(denied.reachable, true)
  assert.ok(!JSON.stringify(denied).includes('secret.invalid'))
  assert.ok(!calls.some(call => ['set', 'unset', 'mutate'].includes(call.method)))
})

test('removing a stored key with an ambient fallback reports the unresolved credential', async () => {
  const { request, creds } = fixture({ onCall({ method, args, creds }) {
    if (method === 'unset') { creds.set(args.ref, { configured: true, source: 'env', writable: true }); return true }
  } })
  await assert.rejects(request('DELETE', '/api/env', { key: 'GATEWAY_API_KEY' }), { status: 409 })
  assert.equal(creds.get('GATEWAY_API_KEY').source, 'env')
  assert.equal((await request('GET', '/api/env')).GATEWAY_API_KEY.is_set, true)
})

test('new derived references that collide are not attached to another provider', async () => {
  const { request, calls } = fixture({ profiles: { 'gateway.alt': { baseURL: 'https://different.example/v1' }, 'gateway-alt': { baseURL: 'https://other.example/v1' } } })
  const rows = await request('GET', '/api/env')
  assert.equal(rows.GATEWAY_ALT_API_KEY, undefined)
  await assert.rejects(request('PUT', '/api/env', { key: 'GATEWAY_ALT_API_KEY', value: 'key' }), { status: 404 })
  assert.ok(!calls.some(call => call.method === 'mutate'))
})
