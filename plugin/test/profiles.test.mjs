import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import WebSocket from 'ws'
import { createProfileRouter } from '../src/profiles.mjs'
import { startHermesServer } from '../src/hermes-server.mjs'

const office = { label: '办公', backend: 'local', expectedDshProfile: 'web' }

function authenticatedConnection(id, events = []) {
  const controller = new AbortController()
  return {
    id,
    signal: controller.signal,
    close: () => controller.abort(),
    emit: event => events.push(event),
  }
}

function representativeLocal(calls) {
  return {
    canonicalSession(args) {
      calls.push({ ...args, method: 'canonicalSession' })
      return { id: 'canonical-root', resolved_id: 'canonical-current' }
    },
    http(args) {
      calls.push(args)
      if (args.path === '/api/sessions') return { sessions: [{ id: 'shared-id', profile: args.profile }], next_cursor: 'cursor-1' }
      if (args.path === '/api/sessions/shared-id/messages') return { session_id: 'shared-id', messages: [] }
      if (args.path === '/api/profiles/projects/tree') return { projects: [{ id: 'workspace-id', sessionIds: ['shared-id'] }] }
      if (args.path === '/api/model/info') return { model: `${args.profile}-model`, provider: 'provider' }
      if (args.path === '/api/model/set' && args.method === 'POST') return { ok: true, model: args.body.model, provider: args.body.provider }
      if (args.path === '/api/env' && args.method === 'GET') return { PROVIDER_API_KEY: { is_set: true, redacted_value: '••••••••' } }
      if (args.path === '/api/env' && args.method === 'PUT') return { ok: true, key: args.body.key }
      if (args.path === '/api/cron/jobs' || args.path === '/api/cron/jobs/schedule-one') {
        const task = { id: 'schedule-one', name: 'Routine', profile: args.profile, profile_name: args.profile, hermes_home: `/profiles/${args.profile}`, is_default_profile: args.isDefaultProfile }
        return args.path === '/api/cron/jobs' ? [task] : task
      }
      return undefined
    },
    rpc(args) {
      calls.push(args)
      switch (args.method) {
        case 'session.create':
        case 'session.activate':
        case 'session.resume': {
          const session_id = args.params.session_id ?? 'created-session'
          const replay_epoch = args.connection.id
          args.connection.emit({ type: 'message.delta', session_id, seq: 1, replay_epoch, payload: { text: 'part' } })
          args.connection.emit({ type: 'approval.request', session_id, seq: 2, replay_epoch, payload: { prompt_id: 'ask-id' } })
          args.connection.emit({ type: 'clarify.request', session_id, seq: 3, replay_epoch, payload: { prompt_id: 'clarify-id', choices: ['Choose'] } })
          return {
            session_id, stored_session_id: session_id, replay_epoch, last_sequence: 0, subscription_id: `${args.connection.id}-${session_id}`,
            prompts: [{ prompt_id: 'ask-id' }, { kind: 'clarify', prompt_id: 'clarify-id' }],
          }
        }
        case 'session.detach': return { detached: true, session_id: args.params.session_id }
        case 'session.events.since': return { events: [], count: 0, latest_seq: 3, replay_epoch: args.connection.id, snapshot_required: false, truncated: false }
        case 'prompt.submit': return { accepted: true }
        case 'approval.respond': return { resolved: 1 }
        case 'clarify.lock': return { status: 'ok', remaining: [] }
        case 'clarify.respond':
        case 'request.answer': return { status: 'ok', resolved: 1 }
        case 'process.list': return { processes: [{ session_id: 'bash-one', command: 'npm test', status: 'exited' }] }
        case 'session.usage': return { input: 20, output: 10, total: 30, credits_lines: [] }
        case 'session.stats': return { input_tokens: 20, output_tokens: 10, total_tokens: 30, credits_lines: [] }
        case 'session.mutate': return args.params.operation === 'branch'
          ? { session_id: args.params.session_id, operation: 'branch', request_id: args.params.request_id,
            revision: 12, execution_generation: 1, branched_session_id: 'branch-child' }
          : { status: 'ok', session_id: args.params.session_id, target_session_id: args.params.session_id, request_id: args.params.request_id, revision: 12, execution_generation: 1, compressed: true }
        case 'rollback.list': return { enabled: false, checkpoints: [] }
        case 'delegation.status': return { active: [], paused: [], max_spawn_depth: 0, max_concurrent_children: 0 }
        case 'session.control.read': return { control: { goal: null, loop: null, heartbeat: null, revision: '0', updated_at: 0 } }
        case 'projects.project_sessions': return { project: { id: args.params.project_id, sessionIds: ['shared-id'] } }
        case 'model.options': return { providers: [{ slug: 'provider', name: 'Provider', models: [`${args.profile}-model`] }] }
        case 'config.get': return { value: 'high' }
        case 'config.set': return { key: args.params.key, value: args.params.value }
        default: return undefined
      }
    },
  }
}

async function privateFixture(t, profile, identity, { approvals = true, readOnly = false, readOnlyApprovals = false,
  modelManagement = false, skillManagement = false, pluginManagement = false, relay = true, workspaceAccess, configureLocal } = {}) {
  const calls = []
  const relayToken = `private-test-token-${profile}`
  const readOnlyToken = `read-only-private-test-token-${profile}`
  const local = representativeLocal(calls)
  configureLocal?.(local)
  const router = createProfileRouter({ profiles: { [profile]: office }, defaultProfile: profile, local })
  const listen = port => startHermesServer({
    host: '127.0.0.1', port, router, instanceId: identity,
    dshProfile: profile,
    authenticate(token) {
      if (token === relayToken) return { id: `relay-${profile}`, profiles: [profile], approvals, modelManagement, skillManagement, pluginManagement, relay, workspaceAccess }
      if (readOnly && token === readOnlyToken) return { id: `relay-read-${profile}`, profiles: [profile], approvals: readOnlyApprovals, relay, workspaceAccess }
    },
  })
  let server = await listen(0)
  const port = server.address.port
  t.after(async () => { await router.close(); await server.close() })
  return {
    calls,
    relayToken,
    readOnlyToken,
    stop: () => server.close(),
    async restart() { await server.close(); server = await listen(port) },
    config: {
      label: profile,
      backend: 'remote',
      instanceId: identity,
      expectedDshProfile: profile,
      endpoint: `http://127.0.0.1:${port}`,
      credentialRef: profile,
      ...(readOnly && { readOnlyCredentialRef: `${profile}-read` }),
    },
  }
}

function request(router, device, path, query, method = 'GET', body) {
  return router.http({ device, method, path, query: new URLSearchParams(query), body })
}

test('remote Skills reads the selected Host and requires skill management on both adapters', async t => {
  const configureLocal = local => {
    local.http = ({ method, path, body, device, profile, query }) => {
      assert.equal(query.get('profile'), profile)
      if (method === 'GET' && path === '/api/skills') return [{ name: `${profile}-skill`, locked: !device.skillManagement }]
      assert.equal(path, '/api/skills/toggle')
      assert.equal(body.profile, profile)
      assert.equal(device.skillManagement, true)
      assert.equal(device.modelManagement, false)
      return { ok: true, name: body.name, enabled: body.enabled }
    }
  }
  const personal = await privateFixture(t, 'personal', 'personal-skills', { skillManagement: true, configureLocal })
  const readonly = await privateFixture(t, 'readonly', 'readonly-skills', { modelManagement: true, configureLocal })
  const router = createProfileRouter({
    profiles: { office, travel: { ...personal.config, upstreamProfile: 'personal' }, readonly: readonly.config },
    defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: ref => ref === 'personal' ? personal.relayToken : readonly.relayToken,
  })
  t.after(() => router.close())
  const owner = { id: 'owner', profiles: ['travel', 'readonly'], skillManagement: true }
  const reader = { id: 'reader', profiles: ['travel'], modelManagement: true }
  assert.deepEqual(await request(router, owner, '/api/skills', { profile: 'travel' }), [{ name: 'personal-skill', locked: false }])
  assert.deepEqual(await request(router, reader, '/api/skills', { profile: 'travel' }), [{ name: 'personal-skill', locked: true }])
  const toggle = (device, profile) => request(router, device, '/api/skills/toggle', { profile }, 'PUT', { name: 'personal-skill', enabled: false, profile })
  await assert.rejects(toggle(reader, 'travel'), { status: 403 })
  await assert.rejects(toggle(owner, 'readonly'), { status: 403 })
  assert.deepEqual(await toggle(owner, 'travel'), { ok: true, name: 'personal-skill', enabled: false })
  await assert.rejects(request(router, owner, '/api/skills/toggle', { profile: 'travel' }, 'PUT', { profile: 'readonly' }), { status: 400 })
})

test('remote Plugins uses the selected Host and requires plugin management at both ends', async t => {
  const configureLocal = local => {
    local.http = ({ device, profile, query }) => {
      assert.equal(query.get('profile'), profile)
      return { plugins: [{ name: `${profile}-bundle`, can_remove: device.pluginManagement === true }] }
    }
    local.rpc = ({ device, params, profile }) => {
      assert.equal(params.profile, profile)
      assert.equal(device.pluginManagement, true)
      return { name: params.name, ok: true }
    }
  }
  const personal = await privateFixture(t, 'personal', 'personal-plugins', { pluginManagement: true, configureLocal })
  const readonly = await privateFixture(t, 'readonly', 'readonly-plugins', { configureLocal })
  const router = createProfileRouter({
    profiles: { office, travel: { ...personal.config, upstreamProfile: 'personal' }, readonly: readonly.config },
    defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: ref => ref === 'personal' ? personal.relayToken : readonly.relayToken,
  })
  const connection = authenticatedConnection('plugin-client')
  t.after(async () => { connection.close(); await router.close() })
  const owner = { id: 'owner', profiles: ['travel', 'readonly'], approvals: true, pluginManagement: true }
  const reader = { id: 'reader', profiles: ['travel'], approvals: true }
  const list = (device, profile) => request(router, device, '/api/dashboard/plugins/hub', { profile })
  assert.deepEqual(await list(owner, 'travel'), { plugins: [{ name: 'personal-bundle', can_remove: true }] })
  assert.deepEqual(await list(reader, 'travel'), { plugins: [{ name: 'personal-bundle', can_remove: false }] })
  assert.deepEqual(await list(owner, 'readonly'), { plugins: [{ name: 'readonly-bundle', can_remove: false }] })
  const toggle = (device, profile) => router.rpc({ device, method: 'plugins.manage', connection,
    params: { action: 'toggle', profile, name: 'personal-bundle', enable: true } })
  await assert.rejects(toggle(reader, 'travel'), { status: 403 })
  await assert.rejects(toggle(owner, 'readonly'), { status: 403 })
  assert.deepEqual(await toggle(owner, 'travel'), { name: 'personal-bundle', ok: true })
})

test('relays archive snapshots and PATCHes to the exact session owner and preserves conflict details', async (t) => {
  const personal = await privateFixture(t, 'personal', 'personal-test', {
    configureLocal(local) {
      const http = local.http
      local.http = args => {
        if (args.path === '/api/sessions/shared-id/mutation-snapshot') {
          return { exists: true, session_id: 'shared-id', runtime_generation: 1, runtime_revision: 12 }
        }
        if (args.path === '/api/sessions/shared-id' && args.method === 'PATCH') {
          assert.match(args.device.id, /^relay:/)
          assert.deepEqual(args.device.workspaceIds, ['work'])
          assert.equal(args.body.profile, 'personal')
          if (args.body.expected_revision !== 12) {
            throw Object.assign(new Error('revision_conflict'), { status: 409, httpDetail: 'revision_conflict' })
          }
          return { ok: true, archived: args.body.archived, session_id: 'shared-id', revision: 12 }
        }
        return http(args)
      }
    },
  })
  const router = createProfileRouter({
    profiles: { office, private: { ...personal.config, upstreamProfile: 'personal' } }, defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: () => personal.relayToken,
  })
  t.after(() => router.close())
  const device = { id: 'phone', workspaceAccess: { private: ['work'] } }
  const { sessions: [row] } = await request(router, device, '/api/sessions', { profile: 'private' })
  const path = `/api/sessions/${row.id}`
  assert.deepEqual(await request(router, device, `${path}/mutation-snapshot`), {
    exists: true, session_id: row.id, runtime_generation: 1, runtime_revision: 12,
  })
  const patch = body => request(router, device, path, {}, 'PATCH', { profile: 'private', ...body })
  assert.deepEqual(await patch({ archived: true, expected_revision: 12, request_id: 'archive-android' }), {
    ok: true, archived: true, session_id: row.id, revision: 12,
  })
  await assert.rejects(patch({ archived: false, expected_revision: 11, request_id: 'restore-android' }), {
    status: 409, message: 'revision_conflict', httpDetail: 'revision_conflict',
  })
  await assert.rejects(patch({ archived: true, profile: 'office' }), { status: 403 })
  assert.equal(await patch({ title: 'Unrelated metadata' }), undefined)
})

test('returns actual APK profile DTOs and tracks selection separately per authorized device', async (t) => {
  const personal = await privateFixture(t, 'personal', 'personal-test')
  const calls = []
  const router = createProfileRouter({
    profiles: { office, personal: personal.config }, defaultProfile: 'office', local: representativeLocal(calls),
    resolveCredential: ref => ref === 'personal' ? personal.relayToken : undefined,
  })
  t.after(() => router.close())
  const a = { id: 'a' }
  const b = { id: 'b', profiles: ['office'] }
  const list = await request(router, a, '/api/profiles')
  assert.deepEqual(list.profiles.map(profile => profile.name), ['office', 'personal'])
  assert.deepEqual(list.profiles[0], {
    name: 'office', path: '/profiles/office', display_name: '办公', description: '',
    description_auto: false, distribution_name: null, distribution_source: null, distribution_version: null,
    gateway_running: true, has_alias: false, has_env: false, is_default: true, model: null, provider: null, skill_count: 0,
  })
  assert.equal(list.profiles[1].gateway_running, true)
  assert.deepEqual(await router.rpc({ device: a, method: 'profiles.list', params: { profile: 'personal' } }), {
    profiles: [{ name: 'personal', path: '/profiles/personal', display_name: 'personal', is_default: false }],
  })
  assert.deepEqual((await request(router, b, '/api/profiles')).profiles.map(profile => profile.name), ['office'])
  assert.deepEqual(await request(router, a, '/api/profiles/active', '', 'POST', { name: 'personal' }), { active: 'personal', ok: true })
  assert.deepEqual(await request(router, a, '/api/profiles/active'), { active: 'personal', current: 'personal' })
  assert.deepEqual(await request(router, b, '/api/profiles/active'), { active: 'office', current: 'office' })
  await assert.rejects(request(router, b, '/api/profiles/active', '', 'POST', { name: 'personal' }), { status: 403 })
  await assert.rejects(router.rpc({ method: 'profiles.list', device: b, params: { profile: 'personal' } }), { rpcCode: -32003 })
  assert.equal(await router.rpc({ method: 'unknown.method', device: b, params: {} }), undefined)
  assert.equal(calls.at(-1).profile, 'office')
  await router.rpc({ method: 'commands.catalog', device: b, params: { session_id: '' } })
  assert.equal(calls.at(-1).profile, 'office')
  assert.equal(calls.at(-1).params.session_id, undefined)
})

test('profile session lookup has no canonical chat before one has been created', async t => {
  const local = { http: () => undefined, rpc: () => undefined }
  const router = createProfileRouter({ profiles: { office }, defaultProfile: 'office', local })
  t.after(() => router.close())
  const request = { device: { id: 'reader', profiles: ['office'] }, method: 'profiles.list', params: { profile: 'office', include_sessions: true } }
  const expected = { profiles: [{ name: 'office', path: '/profiles/office', display_name: '办公', is_default: true }] }
  assert.deepEqual(await router.rpc(request), expected)
  local.canonicalSession = async ({ profile }) => {
    assert.equal(profile, 'office')
    return undefined
  }
  assert.deepEqual(await router.rpc(request), expected)
})

test('profile session lookup returns the canonical chat and scopes its remote identifiers', async t => {
  const personal = await privateFixture(t, 'personal', 'personal-canonical', { readOnly: true })
  const localCalls = []
  const router = createProfileRouter({
    profiles: { office, travel: { ...personal.config, upstreamProfile: 'personal' } }, defaultProfile: 'office', local: representativeLocal(localCalls),
    resolveCredential: ref => ({ personal: personal.relayToken, 'personal-read': personal.readOnlyToken })[ref],
  })
  t.after(() => router.close())
  const connection = authenticatedConnection('canonical-device')
  t.after(connection.close)
  const device = { id: 'reader', profiles: ['office', 'travel'], approvals: false }
  const list = (params, requester = device) => router.rpc({ method: 'profiles.list', params, device: requester, connection })
  const localRow = { name: 'office', path: '/profiles/office', display_name: '办公', is_default: true }
  assert.deepEqual(await list({ profile: 'office' }), { profiles: [localRow] })
  assert.deepEqual(await list({ profile: 'office', include_sessions: false }), { profiles: [localRow] })
  assert.equal(localCalls.length, 0)
  assert.deepEqual(await list({ profile: 'office', include_sessions: true }), {
    profiles: [{ ...localRow, canonical_session: { id: 'canonical-root', resolved_id: 'canonical-current' } }],
  })
  assert.equal(localCalls[0].profile, 'office')
  await assert.rejects(list({ profile: 'travel', include_sessions: true }, { ...device, profiles: ['office'] }), { status: 403 })
  assert.equal(personal.calls.length, 0)
  const { profiles: [remote] } = await list({ profile: 'travel', include_sessions: true })
  assert.equal(remote.name, 'travel')
  assert.equal(remote.path, '/profiles/travel')
  assert.equal(personal.calls[0].profile, 'personal')
  const { id, resolved_id } = remote.canonical_session
  assert.match(id, /^~travel~/)
  assert.match(resolved_id, /^~travel~/)
  assert.notEqual(id, resolved_id)
  const resumed = await router.rpc({ method: 'session.resume', params: { session_id: resolved_id, profile: 'travel' }, device, connection })
  assert.equal(resumed.session_id, resolved_id)
  assert.equal(personal.calls.at(-1).params.session_id, 'canonical-current')
})

test('routes two authorized loopback peers independently and verifies session, project, and event ownership', async (t) => {
  const personal = await privateFixture(t, 'personal', 'personal-test')
  const lab = await privateFixture(t, 'lab', 'lab-test')
  const localCalls = []
  const router = createProfileRouter({
    profiles: { office, personal: personal.config, lab: lab.config }, defaultProfile: 'office', local: representativeLocal(localCalls),
    resolveCredential: ref => ({ personal: personal.relayToken, lab: lab.relayToken })[ref],
  })
  t.after(() => router.close())
  const events = []
  const connection = authenticatedConnection('device-socket', events)
  t.after(connection.close)
  const device = { id: 'authorized', profiles: ['office', 'personal', 'lab'], approvals: true }
  const call = (method, params) => router.rpc({ method, device, params, connection, signal: connection.signal })
  const id = async profile => (await request(router, device, '/api/sessions', { profile })).sessions[0].id
  const [localId, privateId, otherId] = await Promise.all([id('office'), id('personal'), id('lab')])
  assert.equal(localId, 'shared-id')
  assert.match(privateId, /^~personal~/)
  assert.match(otherId, /^~lab~/)
  assert.notEqual(privateId, otherId)
  const page = await request(router, device, '/api/sessions', { profile: 'personal' })
  assert.match(page.next_cursor, /^~personal~/)
  await request(router, device, '/api/sessions', { profile: 'personal', cursor: page.next_cursor })
  assert.equal(personal.calls.at(-1).query.get('cursor'), 'cursor-1')
  await assert.rejects(request(router, device, '/api/sessions', { profile: 'lab', cursor: page.next_cursor }), { status: 403 })

  const [fromPersonal, fromLab] = await Promise.all([
    call('session.resume', { session_id: privateId, profile: 'personal' }),
    call('session.resume', { session_id: otherId, profile: 'lab' }),
  ])
  assert.equal(fromPersonal.session_id, privateId)
  assert.equal(fromPersonal.stored_session_id, privateId)
  assert.equal(fromLab.session_id, otherId)
  assert.ok(events.some(event => event.session_id === privateId && event.type === 'message.delta'))
  assert.ok(events.some(event => event.session_id === otherId && event.type === 'message.delta'))
  assert.equal(personal.calls.at(-1).params.session_id, 'shared-id')
  assert.equal(lab.calls.at(-1).params.session_id, 'shared-id')

  const execution = await call('process.list', { session_id: privateId })
  assert.match(execution.processes[0].session_id, /^~personal~/)
  assert.equal(execution.processes[0].command, 'npm test')
  assert.equal(personal.calls.at(-1).params.session_id, 'shared-id')
  assert.equal((await call('session.usage', { session_id: privateId })).total, 30)
  assert.equal((await call('session.stats', { session_id: privateId })).total_tokens, 30)
  assert.deepEqual(await call('rollback.list', { session_id: privateId }), { enabled: false, checkpoints: [] })
  assert.equal((await call('session.control.read', { session_id: privateId })).control.goal, null)
  assert.deepEqual((await call('delegation.status', { profile: 'personal' })).active, [])
  await assert.rejects(call('process.list', { session_id: privateId, profile: 'lab' }), { status: 403 })
  await assert.rejects(call('session.resume', { session_id: privateId, profile: 'lab' }), { status: 403 })
  await assert.rejects(call('session.resume', { session_id: localId, profile: 'lab' }), { status: 403 })
  await assert.rejects(call('session.resume', { session_id: '~personal~bad' }), { status: 400 })
  await assert.rejects(request(router, device, `/api/sessions/${privateId}/messages`, { profile: 'lab' }), { status: 403 })
  await assert.rejects(request(router, { id: 'restricted', profiles: ['lab'] }, `/api/sessions/${privateId}/messages`), { status: 403 })
  assert.deepEqual(await request(router, device, `/api/sessions/${privateId}/messages`), { session_id: privateId, messages: [] })

  const [routine] = await request(router, device, '/api/cron/jobs', { profile: 'personal' })
  assert.match(routine.id, /^~personal~/)
  assert.equal(routine.profile, 'personal')
  assert.equal(routine.is_default_profile, false)
  assert.deepEqual(await request(router, device, `/api/cron/jobs/${routine.id}`), routine)
  assert.equal(personal.calls.at(-1).path, '/api/cron/jobs/schedule-one')
  await assert.rejects(request(router, device, `/api/cron/jobs/${routine.id}`, { profile: 'lab' }), { status: 403 })
  assert.equal(await request(router, device, '/api/cron/jobs', { profile: 'personal' }, 'POST', {}), undefined)

  const tree = await request(router, device, '/api/profiles/projects/tree', { profile: 'personal' })
  const project = tree.projects[0]
  assert.match(project.id, /^~personal~/)
  assert.deepEqual(project.sessionIds, [privateId])
  const scoped = await call('projects.project_sessions', { project_id: project.id })
  assert.deepEqual(scoped.project, project)
  await assert.rejects(call('projects.project_sessions', { project_id: project.id, profile: 'lab' }), { status: 403 })

  await request(router, device, '/api/profiles/active', '', 'POST', { name: 'lab' })
  assert.deepEqual(await request(router, device, `/api/sessions/${localId}/messages`), { session_id: localId, messages: [] })
  assert.equal(localCalls.at(-1).profile, 'office')
  assert.equal(await call('env.reveal', { profile: 'lab' }), undefined)
  await assert.rejects(request(router, device, '/api/env/reveal', { profile: 'lab' }, 'POST', {}), { status: 403 })
  const personalApproval = events.find(event => event.session_id === privateId && event.type === 'approval.request')
  const personalPrompt = personalApproval.payload.prompt_id
  assert.match(personalPrompt, /^~personal~/)
  const personalClarification = events.find(event => event.session_id === privateId && event.type === 'clarify.request').payload
  const clarifyId = personalClarification.prompt_id
  assert.match(clarifyId, /^~personal~/)
  assert.deepEqual(personalClarification.choices, ['Choose'])
  assert.deepEqual(fromPersonal.prompts, [{ prompt_id: personalPrompt }, { kind: 'clarify', prompt_id: clarifyId }])
  await assert.rejects(call('approval.respond', { session_id: otherId, prompt_id: personalPrompt, choice: 'once' }), { status: 403 })
  assert.deepEqual(await call('approval.respond', { session_id: privateId, prompt_id: personalPrompt, choice: 'once' }), { resolved: 1 })
  assert.equal(personal.calls.at(-1).params.prompt_id, 'ask-id')
  const lock = { request_id: clarifyId, question_id: clarifyId, answer: 'Choose' }
  assert.deepEqual(await call('clarify.lock', lock), { status: 'ok', remaining: [] })
  assert.deepEqual(personal.calls.at(-1).params, { ...lock, request_id:'clarify-id', question_id:'clarify-id', profile:'personal' })
  await assert.rejects(call('clarify.lock', { ...lock, question_id: otherId }), { status: 403 })
  await assert.rejects(call('clarify.respond', { session_id:otherId, prompt_id:clarifyId, answer:'Choose' }), { status: 403 })
  assert.equal((await call('clarify.respond', { session_id:privateId, prompt_id:clarifyId, answer:'Choose' })).resolved, 1)
  assert.equal(personal.calls.at(-1).params.prompt_id, 'clarify-id')
  assert.equal((await call('request.answer', { id:clarifyId, result:{ answer:'Choose' } })).status, 'ok')
  assert.equal(personal.calls.at(-1).params.id, 'clarify-id')
  await assert.rejects(call('request.answer', { id:clarifyId, profile:'lab', result:{ answer:'Choose' } }), { status: 403 })
  const branch = { session_id: privateId, request_id: 'branch-1', operation: 'branch', expected_revision: 12,
    expected_generation: 1, payload: { title: 'Branch', through_message_id: 4 } }
  const branchResult = await call('session.mutate', branch)
  assert.equal(branchResult.session_id, privateId)
  assert.match(branchResult.branched_session_id, /^~personal~/)
  assert.deepEqual(personal.calls.at(-1).params, { ...branch, session_id: 'shared-id', profile: 'personal' })
  await assert.rejects(call('session.mutate', { ...branch, profile: 'lab' }), { status: 403 })
  const compact = { session_id:privateId, request_id:'compact-1', operation:'compress', expected_revision:10, expected_generation:1, payload:{} }
  assert.deepEqual(await call('session.mutate',compact), {status:'ok',session_id:privateId,target_session_id:privateId,request_id:'compact-1',revision:12,execution_generation:1,compressed:true})
  assert.equal(personal.calls.at(-1).params.session_id,'shared-id')
  await assert.rejects(call('session.mutate',{...compact,profile:'lab'}),{status:403})
  assert.equal(await call('session.mutate',{...compact,operation:'rewind'}),undefined)

  const upstream = personal.calls.find(args => args.method === 'session.resume').connection
  const released = once(upstream.signal, 'abort')
  connection.close()
  await released
})

test('uses a verified read-only bridge and suppresses approval data for an unapproved phone', async (t) => {
  const personal = await privateFixture(t, 'personal', 'personal-test', { readOnly: true })
  const router = createProfileRouter({
    profiles: { office, personal: personal.config }, defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: ref => ref === 'personal-read' ? personal.readOnlyToken : personal.relayToken,
  })
  t.after(() => router.close())
  const device = { id: 'reader', approvals: false }
  const events = []
  const connection = authenticatedConnection('reader', events)
  t.after(connection.close)
  const list = await request(router, device, '/api/sessions', { profile: 'personal' })
  const session_id = list.sessions[0].id
  const resumed = await router.rpc({ device, connection, method: 'session.resume', params: { session_id } })
  assert.deepEqual(resumed.prompts, [])
  assert.deepEqual(events.map(event => event.type), ['message.delta'])
  const upstream = personal.calls.find(args => args.method === 'session.resume')
  assert.notEqual(upstream.device.id, 'relay-read-personal')
  assert.equal(upstream.device.id, personal.calls.find(args => args.path === '/api/sessions').device.id)
  assert.equal(upstream.device.approvals, false)
  await assert.rejects(router.rpc({ device, connection, method: 'approval.respond', params: { session_id } }), { status: 403 })
  await assert.rejects(router.rpc({ device, connection, method: 'clarify.respond', params: { session_id } }), { status: 403 })
  await assert.rejects(router.rpc({ device, connection, method: 'request.answer', params: { profile:'personal', id:'local-id' } }), { status: 403 })
  await assert.rejects(router.rpc({ device, connection, method:'session.mutate', params:{session_id,operation:'compress'} }),{status:403})
  assert.ok(personal.calls.every(args => !['approval.respond', 'clarify.respond', 'request.answer', 'session.mutate'].includes(args.method)))
})

test('requires trusted relaying and verifies an explicitly configured read-only credential on HTTP and WS', async (t) => {
  const approving = await privateFixture(t, 'personal', 'personal-test', { readOnly: true, readOnlyApprovals: true })
  const readOnly = await privateFixture(t, 'lab', 'lab-test', { approvals: true })
  const legacy = await privateFixture(t, 'legacy', 'legacy-test', { relay: false })
  const router = createProfileRouter({
    profiles: { office, personal: approving.config, lab: readOnly.config, legacy: legacy.config }, defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: ref => ({ personal: approving.relayToken, 'personal-read': approving.readOnlyToken, lab: readOnly.relayToken, legacy: legacy.relayToken })[ref],
  })
  t.after(() => router.close())
  const device = { id: 'reader', approvals: false }
  const connection = authenticatedConnection('reader')
  t.after(connection.close)
  const call = (method, params) => router.rpc({ method, params, device, connection })
  const denied = { message: 'Profile backend requires a verified read-only credential', status: 403, rpcCode: -32003 }
  await assert.rejects(request(router, device, '/api/sessions', { profile: 'personal' }), denied)
  await assert.rejects(call('session.active_list', { profile: 'personal' }), denied)
  assert.equal(approving.calls.length, 0)
  await assert.rejects(request(router, device, '/api/sessions', { profile: 'legacy' }), { status: 403 })
  await assert.rejects(call('session.active_list', { profile: 'legacy' }), { status: 403 })
  assert.equal(legacy.calls.length, 0)
  const lab = await request(router, device, '/api/sessions', { profile: 'lab' })
  const result = await call('session.resume', { session_id: lab.sessions[0].id })
  assert.equal(result.session_id, lab.sessions[0].id)
  assert.equal(readOnly.calls.at(-1).device.approvals, false)
})

test('rejects wrong backend identity and keeps local operations available when a backend is offline', async (t) => {
  const personal = await privateFixture(t, 'personal', 'personal-test')
  const router = createProfileRouter({
    profiles: { office, personal: { ...personal.config, instanceId: 'different-host' } },
    defaultProfile: 'office', local: representativeLocal([]), resolveCredential: () => personal.relayToken,
  })
  t.after(() => router.close())
  const device = { id: 'a' }
  const before = await request(router, device, '/api/profiles')
  assert.equal(before.profiles[1].gateway_running, false)
  await assert.rejects(request(router, device, '/api/sessions', { profile: 'personal' }), { status: 503 })
  assert.equal(personal.calls.length, 0)
  await personal.stop()
  assert.equal((await request(router, device, '/api/profiles')).profiles[1].gateway_running, false)
  assert.equal((await request(router, device, '/api/sessions')).sessions.length, 1)
  await router.close()
  await assert.rejects(request(router, device, '/api/profiles'), { status: 503 })
})

test('routes model operations by exact profile and fences global credential writes at both adapters', async t => {
  const personal = await privateFixture(t, 'personal', 'personal-models', { modelManagement: true })
  const lab = await privateFixture(t, 'lab', 'lab-models')
  const router = createProfileRouter({
    profiles: { office, personal: personal.config, lab: lab.config }, defaultProfile: 'office', local: representativeLocal([]),
    resolveCredential: ref => ({ personal: personal.relayToken, lab: lab.relayToken })[ref],
  })
  t.after(() => router.close())
  const owner = { id: 'owner', approvals: true, modelManagement: true, profiles: ['office', 'personal', 'lab'] }
  const viewer = { id: 'viewer', approvals: false, modelManagement: false, profiles: ['personal'] }
  const connection = authenticatedConnection('model-device')
  t.after(connection.close)
  const call = (device, method, params) => router.rpc({ device, method, params, signal: connection.signal, connection })
  assert.deepEqual(await request(router, viewer, '/api/model/info', { profile: 'personal' }), { model: 'personal-model', provider: 'provider' })
  assert.equal((await request(router, viewer, '/api/env', { profile: 'personal' })).PROVIDER_API_KEY.is_set, true)
  const assignment = { provider: 'provider', model: 'personal-model', scope: 'main' }
  const key = { key: 'PROVIDER_API_KEY', value: 'test-credential' }
  await assert.rejects(request(router, viewer, '/api/model/set', { profile: 'personal' }, 'POST', assignment), { status: 403 })
  await assert.rejects(request(router, viewer, '/api/env', { profile: 'personal' }, 'PUT', key), { status: 403 })
  await assert.rejects(request(router, owner, '/api/env', { profile: 'lab' }, 'PUT', key), { status: 403 })
  assert.deepEqual(await request(router, owner, '/api/model/set', { profile: 'personal' }, 'POST', assignment), { ok: true, model: 'personal-model', provider: 'provider' })
  assert.deepEqual(await request(router, owner, '/api/env', { profile: 'personal' }, 'PUT', key), { ok: true, key: key.key })
  assert.equal(personal.calls.at(-1).body.profile, 'personal')
  assert.equal(lab.calls.length, 0)
  await assert.rejects(request(router, owner, '/api/env/reveal', { profile: 'personal' }, 'POST', { key: key.key }), { status: 403 })
  const sessionId = (await request(router, owner, '/api/sessions', { profile: 'personal' })).sessions[0].id
  assert.equal((await call(owner, 'model.options', { session_id: sessionId })).providers[0].models[0], 'personal-model')
  assert.equal(personal.calls.at(-1).params.session_id, 'shared-id')
  assert.equal(await call(owner, 'config.get', { profile: 'personal', key: 'secret' }), undefined)
  assert.equal(await call(owner, 'config.set', { profile: 'personal', key: 'api_key', value: 'test' }), undefined)
  await assert.rejects(call(viewer, 'config.set', { session_id: sessionId, key: 'model', value: 'other' }), { status: 403 })
  assert.deepEqual(await call(owner, 'config.set', { session_id: sessionId, key: 'reasoning', scope: 'session', value: 'high' }), { key: 'reasoning', value: 'high' })
  assert.equal(personal.calls.at(-1).params.session_id, 'shared-id')
  await assert.rejects(call(owner, 'config.set', { session_id: sessionId, profile: 'lab', key: 'reasoning', value: 'high' }), { status: 403 })
})

test('isolates include_sessions failures while retaining available rows and cancellation', async t => {
  const personal = await privateFixture(t, 'personal', 'available-profile')
  const lab = await privateFixture(t, 'lab', 'unavailable-profile')
  const local = representativeLocal([])
  const router = createProfileRouter({ profiles: { office, personal: personal.config, lab: lab.config }, defaultProfile: 'office', local,
    resolveCredential: ref => ({ personal: personal.relayToken, lab: lab.relayToken })[ref] })
  t.after(() => router.close())
  const connection = authenticatedConnection('phone')
  t.after(connection.close)
  const device = { id: 'phone', approvals: true }
  await lab.stop()
  const lookup = signal => router.rpc({ connection, device, signal, method: 'profiles.list', params: { include_sessions: true } })
  const { profiles } = await lookup()
  assert.deepEqual(profiles.map(row => row.name), ['office', 'personal', 'lab'])
  assert.equal(profiles[0].canonical_session.id, 'canonical-root')
  assert.match(profiles[1].canonical_session.id, /^~personal~/)
  assert.equal(profiles[2].available, false)
  assert.equal(profiles[2].canonical_session, undefined)
  local.canonicalSession = () => { throw new Error('Host lookup failed') }
  assert.equal((await lookup()).profiles[0].available, false)
  local.canonicalSession = () => new Promise(() => {})
  const cancelled = new AbortController()
  const pending = lookup(cancelled.signal)
  const reason = new Error('Request cancelled')
  cancelled.abort(reason)
  await assert.rejects(pending, error => error === reason)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function until(predicate, timeout = 4000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  assert.fail('Timed out waiting for profile relay activity')
}

test('orders remote attach and creation snapshots before live events while unrelated streams continue', async t => {
  let failActivation = false
  const personal = await privateFixture(t, 'personal', 'ordered-profile', {
    configureLocal(local) {
      const rpc = local.rpc
      local.rpc = args => {
        const result = rpc(args)
        if (args.method === 'session.create') {
          args.connection.emit({ type: 'message.delta', session_id: 'shared-id', replay_epoch: args.connection.id, seq: 4, payload: { text: 'other stream' } })
        }
        if (failActivation && args.method === 'session.activate') throw Object.assign(new Error('attach failed'), { rpcCode: -32000 })
        return result
      }
    },
  })
  const router = createProfileRouter({ profiles: { personal: personal.config }, defaultProfile: 'personal', resolveCredential: () => personal.relayToken })
  t.after(() => router.close())
  const events = []
  const connection = authenticatedConnection('phone', events)
  t.after(connection.close)
  const device = { id: 'phone', approvals: true }
  const id = (await request(router, device, '/api/sessions')).sessions[0].id
  const call = (method, params, afterReply) => router.rpc({ connection, device, method, params, afterReply })
  await call('session.resume', { session_id: id })
  events.length = 0
  const afterCreate = deferred()
  const created = await call('session.create', {}, afterCreate.promise)
  assert.deepEqual(events.map(event => event.payload.text), ['other stream'])
  afterCreate.resolve()
  await until(() => events.some(event => event.session_id === created.session_id))
  assert.equal(events.find(event => event.session_id === created.session_id).type, 'message.delta')
  events.length = 0
  const afterActivate = deferred()
  assert.equal((await call('session.activate', { session_id: id }, afterActivate.promise)).session_id, id)
  assert.equal(events.length, 0)
  afterActivate.resolve()
  await until(() => events.length === 3)
  events.length = 0
  failActivation = true
  const afterFailure = deferred()
  await assert.rejects(call('session.activate', { session_id: id }, afterFailure.promise), { rpcCode: -32000 })
  assert.equal(events.length, 0)
  afterFailure.reject(new Error('reply could not be delivered'))
  await until(() => events.length === 3)
})

test('enqueues the downstream JSON-RPC snapshot before relayed live frames', async t => {
  const personal = await privateFixture(t, 'personal', 'wire-ordering')
  const router = createProfileRouter({ profiles: { personal: personal.config }, defaultProfile: 'personal', resolveCredential: () => personal.relayToken })
  t.after(() => router.close())
  const device = { id: 'phone', approvals: true }
  const id = (await request(router, device, '/api/sessions')).sessions[0].id
  const server = await startHermesServer({ host: '127.0.0.1', port: 0, router, authenticate: token => token === 'phone-token' ? device : undefined })
  t.after(() => server.close())
  const socket = new WebSocket(`ws://127.0.0.1:${server.address.port}/api/ws?token=phone-token`)
  t.after(() => socket.terminate())
  const frames = []
  socket.on('message', data => frames.push(JSON.parse(data.toString())))
  await once(socket, 'open')
  socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session.activate', params: { session_id: id } }))
  await until(() => frames.some(frame => frame.params?.type === 'message.delta'))
  assert.equal(frames[1].id, 1)
  assert.equal(frames[1].result.session_id, id)
  assert.equal(frames[2].params.type, 'message.delta')
})

test('reconnects after a Host restart, restores active subscriptions only and invalidates old replay cursors', async t => {
  const personal = await privateFixture(t, 'personal', 'restarting-profile')
  const router = createProfileRouter({ profiles: { personal: personal.config }, defaultProfile: 'personal', resolveCredential: () => personal.relayToken })
  t.after(() => router.close())
  const events = []
  const connection = authenticatedConnection('phone', events)
  t.after(connection.close)
  const device = { id: 'phone', approvals: true }
  const id = (await request(router, device, '/api/sessions')).sessions[0].id
  const call = (method, params) => router.rpc({ connection, device, method, params })
  const snapshot = await call('session.resume', { session_id: id })
  const created = await call('session.create', {})
  await call('session.detach', { session_id: created.session_id, subscription_id: created.subscription_id })
  await call('prompt.submit', { session_id: id, text: 'send once' })
  const before = personal.calls.length
  events.length = 0
  await personal.stop()
  await delay(180)
  await personal.restart()
  // A connection attempt can consume the backend's full ten-second deadline.
  await until(() => events.some(event => event.type === 'session.replay_gap'), 15000)
  const restored = personal.calls.slice(before)
  assert.deepEqual(restored.map(args => args.method), ['session.resume'])
  assert.equal(restored[0].params.session_id, 'shared-id')
  assert.equal(restored[0].params.omit_messages, true)
  assert.equal(restored[0].params.defer_history, true)
  assert.deepEqual(events.filter(event => event.type === 'session.replay_gap' || Number.isSafeInteger(event.seq)).map(event => event.type), ['session.replay_gap'])
  assert.equal(events[0].session_id, id)
  assert.equal(events[0].seq, undefined)
  assert.equal(events[0].replay_epoch, undefined)
  const since = await call('session.events.since', { session_id: id, last_sequence: 3, replay_epoch: snapshot.replay_epoch })
  assert.equal(since.snapshot_required, true)
  assert.equal(since.truncated, true)
  assert.deepEqual(since.events, [])
  const restoredSubscription = `${restored[0].connection.id}-shared-id`
  await call('session.detach', { session_id: id, subscription_id: snapshot.subscription_id })
  assert.equal(personal.calls.at(-1).params.subscription_id, restoredSubscription)
  const detached = personal.calls.length
  await personal.restart()
  await delay(300)
  assert.equal(personal.calls.length, detached)
})

test('intersects device workspace grants and preserves distinct device identity through multiple relay hops', async t => {
  const personal = await privateFixture(t, 'personal', 'scope-host', { modelManagement: true, workspaceAccess: { personal: ['allowed', 'host-only'] } })
  const middle = createProfileRouter({ profiles: { mid: { ...personal.config, upstreamProfile: 'personal' } }, defaultProfile: 'mid', resolveCredential: () => personal.relayToken })
  const middleServer = await startHermesServer({ host: '127.0.0.1', port: 0, router: middle, instanceId: 'scope-middle', dshProfile: 'middle',
    authenticate: token => token === 'middle-token' ? { id: 'middle-relay', profiles: ['mid'], relay: true, approvals: false, modelManagement: false, workspaceAccess: { mid: ['allowed', 'middle-only'] } } : undefined })
  t.after(async () => { await middle.close(); await middleServer.close() })
  const localCalls = []
  const router = createProfileRouter({ profiles: { office, travel: { backend: 'remote', endpoint: `http://127.0.0.1:${middleServer.address.port}`,
    credentialRef: 'middle', instanceId: 'scope-middle', expectedDshProfile: 'middle', upstreamProfile: 'mid' } }, defaultProfile: 'office',
  local: representativeLocal(localCalls), resolveCredential: () => 'middle-token' })
  t.after(() => router.close())
  const device = { id: 'phone-a', approvals: true, modelManagement: true, workspaceAccess: { office: ['local', 'excluded'], travel: ['allowed', 'front-only'] }, workspaceIds: ['allowed', 'local'] }
  await request(router, device, '/api/sessions', { profile: 'office' })
  assert.deepEqual(localCalls.at(-1).device.workspaceIds, ['local'])
  const { sessions } = await request(router, device, '/api/sessions', { profile: 'travel' })
  const first = personal.calls.at(-1).device
  assert.deepEqual(first.workspaceIds, ['allowed'])
  assert.equal(first.approvals, false)
  assert.equal(first.modelManagement, false)
  const connection = authenticatedConnection('phone-a')
  t.after(connection.close)
  const snapshot = await router.rpc({ device, connection, method: 'session.resume', params: { session_id: sessions[0].id } })
  assert.equal(personal.calls.at(-1).device.id, first.id)
  assert.deepEqual(snapshot.prompts, [])
  await assert.rejects(router.rpc({ device, connection, method: 'approval.respond', params: { session_id: sessions[0].id } }), { status: 403 })
  assert.ok(personal.calls.every(args => args.method !== 'approval.respond'))
  await request(router, { ...device, id: 'phone-b', workspaceAccess: { travel: [] } }, '/api/sessions', { profile: 'travel' })
  assert.notEqual(personal.calls.at(-1).device.id, first.id)
  assert.deepEqual(personal.calls.at(-1).device.workspaceIds, [])
  await assert.rejects(request(router, device, '/api/model/set', { profile: 'travel' }, 'POST', { model: 'x' }), { status: 403 })
  assert.ok(personal.calls.every(args => args.path !== '/api/model/set'))
})

test('allows only trusted HTTPS or loopback backend origins', () => {
  for (const endpoint of ['http://example.test', 'https://name@example.test', 'https://example.test/path', 'file:///tmp']) {
    assert.throws(() => createProfileRouter({
      profiles: { personal: { backend: 'remote', endpoint, instanceId: 'instance', expectedDshProfile: 'personal', credentialRef: 'token' } },
      defaultProfile: 'personal',
    }), TypeError)
  }
})
