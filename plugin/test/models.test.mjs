import assert from 'node:assert/strict'
import test from 'node:test'
import { createModels } from '../src/models.mjs'

const profile = 'office'
const device = { id: 'phone', profiles: [profile], approvals: true, modelManagement: true }
const signal = AbortSignal.timeout(5000)
const alpha = { provider: 'alpha', model: 'vendor/shared', reasoningEffort: 'high' }
const beta = { provider: 'beta', model: 'vendor/shared' }
const stored = { provider: 'beta', model: 'beta-only', reasoningEffort: 'low' }
const modelCatalog = {
  default: alpha,
  failures: [],
  routableProviders: ['alpha', 'beta'],
  groups: [
    { id: 'alpha', name: 'Alpha', models: [{ id: 'vendor/shared', name: 'Shared',
      reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }] } }] },
    { id: 'beta', name: 'Beta', models: [
      { id: 'vendor/shared', name: 'Shared' },
      { id: 'beta-only', name: 'Beta only', reasoning: { efforts: [{ id: 'off' }, { id: 'low' }] } },
    ] },
  ],
}

function fixture({ describeModel, failStateRead, executionGeneration, authorizeSession } = {}) {
  const calls = []
  const catalog = structuredClone(modelCatalog)
  let cursor = 8
  let stateReads = 0
  const rows = [
    { sessionId: 'cold', projections: { values: { modelSelection: { next: stored } } } },
    { sessionId: 'new' },
    { sessionId: 'child', origin: 'subagent' },
  ]
  const models = createModels({ executionGeneration, authorizeSession, dsh: {
    async call(namespace, method, params, requestedSignal) {
      assert.equal(namespace, 'session')
      assert.equal(requestedSignal, signal)
      calls.push([method, params])
      if (method === 'modelCatalog') return catalog
      if (method === 'list') return { items: rows }
      if (method === 'state') {
        stateReads += 1
        if (stateReads === failStateRead) throw new Error('Session state unavailable')
        return { cursor }
      }
      assert.fail(`Unexpected DSH method ${method}`)
    },
    async selectSessionModel(sessionId, selection, requestedSignal) {
      assert.equal(requestedSignal, signal)
      calls.push(['selectSessionModel', sessionId, selection])
      cursor += 1
      rows.find(row => row.sessionId === sessionId).projections = { values: { modelSelection: { next: selection } } }
      return selection
    },
    async saveDefaultModel(selection, requestedSignal) {
      assert.equal(requestedSignal, signal)
      calls.push(['saveDefaultModel', selection])
      catalog.default = selection
      return selection
    },
    ...(describeModel ? { describeModel } : {}),
  } })
  return {
    calls,
    http: (method, path, options = {}) => models.http({ method, path, device, profile, signal, ...options }),
    rpc: (method, params, options = {}) => models.rpc({ method, params, device, profile, signal, ...options }),
  }
}

test('model options use the native provider shape and read a session passively', async () => {
  const { rpc, calls } = fixture()
  const draft = await rpc('model.options', { profile })
  assert.deepEqual(draft, {
    model: 'vendor/shared', provider: 'alpha',
    providers: [
      { slug: 'alpha', name: 'Alpha', authenticated: true, is_current: true, models: ['vendor/shared'], total_models: 1,
        capabilities: { 'vendor/shared': { fast: false, reasoning: true, can_disable_reasoning: false } } },
      { slug: 'beta', name: 'Beta', authenticated: true, is_current: false, models: ['vendor/shared', 'beta-only'], total_models: 2,
        capabilities: { 'vendor/shared': { fast: false, reasoning: false, can_disable_reasoning: false },
          'beta-only': { fast: false, reasoning: true, can_disable_reasoning: true } } },
    ],
  })
  assert.deepEqual(calls, [['modelCatalog', {}]])
  const chat = await rpc('model.options', { profile, session_id: 'cold' }, { device: { profiles: [profile] } })
  assert.equal(chat.provider, stored.provider)
  assert.equal(chat.model, stored.model)
  assert.deepEqual(chat.providers.map(group => group.is_current), [false, true])
  assert.deepEqual(calls.slice(1), [['modelCatalog', {}], ['list', { _request: {} }]])
  assert.deepEqual(await rpc('config.get', { profile, key: 'reasoning' }), { value: 'high' })
  assert.deepEqual(await rpc('config.get', { profile, key: 'reasoning', session_id: 'cold' }), { value: 'low' })
  assert.equal(await rpc('config.get', { key: 'env' }), undefined)
})

test('session model operations respect workspace membership before reads and writes', async () => {
  const { rpc, calls } = fixture({ authorizeSession: async (id, args) => {
    assert.deepEqual(args.device.workspaceIds, ['workspace-a'])
    return id === 'cold'
  } })
  const scoped = { device: { ...device, workspaceIds: ['workspace-a'] } }
  await assert.rejects(rpc('model.options', { session_id: 'new' }, scoped), { status: 404 })
  await assert.rejects(rpc('config.set', { session_id: 'new', key: 'reasoning', value: 'high' }, scoped), { status: 404 })
  assert.deepEqual(calls, [])
  assert.equal((await rpc('model.options', { session_id: 'cold' }, scoped)).provider, stored.provider)
})

test('session model setting distinguishes duplicate model IDs across providers', async () => {
  const { http, rpc, calls } = fixture()
  const result = await rpc('config.set', { profile, session_id: 'new', key: 'model', value: 'vendor/shared --provider beta --session' })
  assert.deepEqual(result, {
    key: 'model', scope: 'session', value: 'vendor/shared',
    info: { model: 'vendor/shared', provider: 'beta' },
  })
  assert.deepEqual(calls.at(-1), ['selectSessionModel', 'new', beta])
  assert.equal((await rpc('model.options', { session_id: 'new' })).provider, 'beta')
  assert.equal((await http('GET', '/api/model/info')).provider, 'alpha')
  assert.equal(calls.some(([method]) => method === 'saveDefaultModel'), false)
})

function mutation(overrides = {}) {
  return { profile, session_id: 'cold', request_id: 'model-update', expected_generation: 1,
    expected_revision: 4, operation: 'model', payload: beta, ...overrides }
}

test('authority model mutation returns a revision receipt and deduplicates retries', async () => {
  const { rpc, calls } = fixture()
  const params = mutation()
  const expected = { status: 'ok', ...beta, session_id: 'cold', target_session_id: 'cold', request_id: 'model-update',
    revision: 10, execution_generation: 1 }
  const receipts = await Promise.all([rpc('session.mutate', params), rpc('session.mutate', { ...params, payload: { model: beta.model, provider: beta.provider } })])
  assert.deepEqual(receipts, [expected, expected])
  assert.deepEqual(await rpc('session.mutate', params), expected)
  assert.deepEqual(calls, [
    ['list', { _request: {} }], ['state', { request: { sessionId: 'cold' } }], ['modelCatalog', {}],
    ['selectSessionModel', 'cold', beta], ['state', { request: { sessionId: 'cold' } }],
  ])
  await assert.rejects(rpc('session.mutate', { ...params, payload: { provider: alpha.provider, model: alpha.model } }),
    { status: 409, message: /Request ID was already used/ })
  assert.equal(calls.filter(([method]) => method === 'selectSessionModel').length, 1)

  const otherDevice = { ...device, id: 'other' }
  assert.equal((await rpc('session.mutate', params, { device: otherDevice })).revision, 11)
  assert.equal(calls.filter(([method]) => method === 'selectSessionModel').length, 2)
})

test('authority mutation recovers a receipt without selecting again if the post-commit read fails', async () => {
  const { rpc, calls } = fixture({ failStateRead: 2 })
  await assert.rejects(rpc('session.mutate', mutation()), /Session state unavailable/)
  await assert.rejects(rpc('session.mutate', mutation({ payload: { provider: 'beta', model: 'beta-only' } })), { status: 409 })
  assert.equal((await rpc('session.mutate', mutation())).revision, 10)
  assert.equal(calls.filter(([method]) => method === 'state').length, 3)
  assert.equal(calls.filter(([method]) => method === 'selectSessionModel').length, 1)
})

test('authority mutation rejects invalid revisions, ownership, and payload before selection', async () => {
  const { rpc, calls } = fixture({ executionGeneration: 3 })
  const params = mutation({ expected_generation: 3 })
  await assert.rejects(rpc('session.mutate', params, { device: { ...device, approvals: false } }), { status: 403 })
  await assert.rejects(rpc('session.mutate', { ...params, profile: 'other' }), /conflicting profile/)
  await assert.rejects(rpc('session.mutate', { ...params, request_id: '' }), /request_id is required/)
  await assert.rejects(rpc('session.mutate', { ...params, expected_generation: 1 }), { status: 409 })
  await assert.rejects(rpc('session.mutate', { ...params, expected_revision: 1.5 }), /Invalid expected revision/)
  await assert.rejects(rpc('session.mutate', { ...params, payload: { ...beta, confirm: 'unsupported' } }), /Invalid model mutation payload/)
  await assert.rejects(rpc('session.mutate', { ...params, session_id: 'child' }), { status: 404 })
  await assert.rejects(rpc('session.mutate', { ...params, expected_revision: 10 }), { status: 409, message: /Session revision changed/ })
  assert.equal(await rpc('session.mutate', { ...params, operation: 'compress' }), undefined)
  assert.equal(calls.some(([method]) => method === 'selectSessionModel'), false)
  const result = await rpc('session.mutate', { ...params, expected_revision: 9 })
  assert.equal(result.revision, 10)
  assert.equal(result.execution_generation, 3)
})

test('reasoning updates use the current model and reject unavailable efforts', async () => {
  const { rpc, calls } = fixture()
  assert.deepEqual(await rpc('config.set', { profile, session_id: 'cold', key: 'reasoning', value: 'none', scope: 'session' }), {
    key: 'reasoning', scope: 'session', value: 'none',
    info: { model: 'beta-only', provider: 'beta', reasoning_effort: 'none' },
  })
  assert.deepEqual(calls.at(-1), ['selectSessionModel', 'cold', { ...stored, reasoningEffort: 'off' }])
  assert.deepEqual(await rpc('config.get', { profile, key: 'reasoning', session_id: 'cold' }), { value: 'none' })
  await assert.rejects(rpc('config.set', { session_id: 'cold', key: 'reasoning', value: 'high' }), /does not support/)
  assert.equal(calls.filter(([method]) => method === 'selectSessionModel').length, 1)
})

test('ordered chat changes apply reasoning to the newly selected model', async () => {
  const { rpc, calls } = fixture()
  await Promise.all([
    rpc('config.set', { session_id: 'new', key: 'model', value: 'beta-only --provider beta --session' }),
    rpc('config.set', { session_id: 'new', key: 'reasoning', value: 'low' }),
  ])
  assert.deepEqual(calls.filter(([method]) => method === 'selectSessionModel'), [
    ['selectSessionModel', 'new', { provider: 'beta', model: 'beta-only' }],
    ['selectSessionModel', 'new', stored],
  ])
})

test('profile model routes report real defaults and available metadata', async () => {
  const { http, calls } = fixture({ describeModel: async (provider, model, requestedSignal) => {
    assert.deepEqual({ provider, model }, { provider: alpha.provider, model: alpha.model })
    assert.equal(requestedSignal, signal)
    return { context: { contextWindow: 65536 }, inputModalities: ['text', 'image'], defaultMaxTokens: 999 }
  } })
  assert.deepEqual(await http('GET', '/api/model/info', { query: new URLSearchParams('profile=office') }), {
    model: 'vendor/shared', provider: 'alpha', auto_context_length: 65536, config_context_length: 0,
    effective_context_length: 65536, capabilities: { context_window: 65536, supports_reasoning: true, supports_vision: true },
  })
  assert.deepEqual(await http('GET', '/api/model/auxiliary'), { main: { model: 'vendor/shared', provider: 'alpha' }, tasks: [] })
  assert.deepEqual(await http('GET', '/api/model/recommended-default', { query: new URLSearchParams('provider=beta') }), {
    model: 'vendor/shared', provider: 'beta', free_tier: null,
  })
  assert.deepEqual(await http('GET', '/api/model/recommended-default', { query: new URLSearchParams('provider=unknown') }), {
    model: '', provider: 'unknown', free_tier: null,
  })
  assert.deepEqual(await http('POST', '/api/model/set', {
    body: { scope: 'main', provider: 'beta', model: 'beta-only', profile, reasoning_effort: 'low', confirm_expensive_model: false },
    device: { profiles: [profile], modelManagement: true },
  }), { ok: true, scope: 'main', model: 'beta-only', provider: 'beta', reasoning_effort: 'low' })
  assert.deepEqual(calls.at(-1), ['saveDefaultModel', stored])
  assert.deepEqual(await http('GET', '/api/model/auxiliary'), { main: { model: 'beta-only', provider: 'beta' }, tasks: [] })
  assert.equal(calls.some(([method]) => method === 'selectSessionModel'), false)
})

test('guards isolate profile defaults, session mutations, and unsupported operations', async () => {
  const { http, rpc, calls } = fixture()
  const params = { profile, session_id: 'cold', key: 'model', value: 'vendor/shared --provider beta --session' }
  const body = { scope: 'main', provider: 'beta', model: 'vendor/shared', profile }
  await assert.rejects(rpc('config.set', params, { device: { modelManagement: true } }), { status: 403, rpcCode: -32003 })
  await assert.rejects(http('POST', '/api/model/set', { body, device: { approvals: true } }), { status: 403, rpcCode: -32003 })
  await assert.rejects(rpc('config.set', { ...params, profile: 'other' }), { status: 400 })
  await assert.rejects(http('GET', '/api/model/info', { query: new URLSearchParams('profile=office&profile=other') }), { status: 400 })
  await assert.rejects(rpc('model.options', {}, { device: { profiles: ['other'] } }), { status: 403 })
  await assert.rejects(rpc('config.set', { ...params, session_id: '' }), /session_id is required/)
  await assert.rejects(rpc('config.set', { ...params, scope: 'profile' }), /session scope/)
  await assert.rejects(rpc('config.set', { ...params, value: 'vendor/shared --provider beta --session --profile other' }), /Expected a session model/)
  await assert.rejects(rpc('config.set', { ...params, session_id: 'child' }), { status: 404 })
  await assert.rejects(rpc('model.options', { session_id: 'unknown' }), { status: 404 })
  await assert.rejects(rpc('config.set', { ...params, value: 'beta-only --provider alpha --session' }), /Unknown or unavailable model/)
  await assert.rejects(http('POST', '/api/model/set', { body: { ...body, scope: 'auxiliary', task: 'title' } }), { status: 501 })
  await assert.rejects(http('POST', '/api/model/set', { body: { ...body, base_url: 'https://example.com/v1' } }), { status: 400 })
  await assert.rejects(http('GET', '/api/model/moa'), { status: 501 })
  await assert.rejects(http('PUT', '/api/model/moa'), { status: 501 })
  await assert.rejects(http('PUT', '/api/model/moa', { device: {} }), { status: 403 })
  assert.equal(await http('GET', '/api/providers'), undefined)
  assert.equal(await rpc('config.set', { key: 'arbitrary' }), undefined)
  assert.equal(calls.some(([method]) => method === 'saveDefaultModel' || method === 'selectSessionModel'), false)
})
