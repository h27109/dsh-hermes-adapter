import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { WebSocketServer } from 'ws'
import { createDshClient } from '../src/dsh-client.mjs'

async function fixture(t, { location = './api/remote.mux', services = {}, onRpc, onStream } = {}) {
  const exchanges = []
  const calls = []
  const sockets = []
  const frames = []
  const peers = new Map()
  let origin

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin)
    if (request.headers.origin !== origin) {
      response.writeHead(403).end()
      return
    }
    if (url.pathname === '/connect') {
      if (request.method !== 'GET' || url.searchParams.get('token') !== 'fixture-startup-token' || request.headers.cookie) {
        response.writeHead(401).end()
        return
      }
      const interactions = url.searchParams.get('interactions')
      if (interactions !== 'none' && interactions !== 'answer') {
        response.writeHead(400).end()
        return
      }
      const cookie = `dsh-auth-fixture=peer-${exchanges.length + 1}`
      const peer = { cookie, interactions }
      exchanges.push(peer)
      peers.set(cookie, peer)
      response.writeHead(302, { Location: location, 'Set-Cookie': `${cookie}; Path=/; HttpOnly; SameSite=Strict` }).end()
      return
    }
    const peer = peers.get(request.headers.cookie)
    if (!peer || request.method !== 'POST') {
      response.writeHead(401).end()
      return
    }
    let text = ''
    for await (const data of request) text += data
    const body = JSON.parse(text)
    calls.push({ peer, url, body })
    if (body.type !== 'client-request' || url.pathname !== `/api/${body.method}`
      || request.headers['content-type'] !== 'application/json') {
      response.writeHead(400).end()
      return
    }
    const result = onRpc?.({ body, peer, response }) ?? { ok: true, value: { items: [] } }
    if (response.writableEnded) return
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result }))
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    const peer = peers.get(request.headers.cookie)
    if (request.url !== '/api/remote.mux' || request.headers.origin !== origin || !peer || peer.websocket) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, websocket => {
      peer.websocket = websocket
      sockets.push(websocket)
      websocket.once('close', () => peers.delete(peer.cookie))
      websocket.on('message', data => {
        const frame = JSON.parse(data.toString())
        frames.push({ peer, frame })
        const send = value => websocket.send(JSON.stringify({ streamId: frame.streamId, ...value }))
        if (frame.type === 'open') onStream?.({ frame, peer, send, websocket })
      })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  origin = `http://127.0.0.1:${server.address().port}`
  const client = createDshClient({
    ctx: {
      webServer: { getOrigin: () => origin },
      connection: {
        authenticatedUrl(base) {
          const url = new URL(base)
          url.searchParams.set('token', 'fixture-startup-token')
          return url.href
        },
      },
      ...services,
    },
  })
  t.after(async () => {
    await client.close()
    for (const socket of sockets) socket.terminate()
    await new Promise(resolve => wss.close(resolve))
    await new Promise(resolve => server.close(resolve))
  })
  return { client, calls, exchanges, frames, sockets }
}

async function collect(iterable) {
  const values = []
  for await (const value of iterable) values.push(value)
  return values
}

const address = { kind: 'session', sessionId: 'session-A' }

test('official connect exchange and exact unary/mux payloads share the passive Peer', async t => {
  const { client, calls, exchanges, frames } = await fixture(t, {
    onStream({ frame, send }) {
      if (frame.endpoint === 'session/follow') send({ type: 'item', value: { type: 'snapshot' } })
      else send({ type: 'item', value: { type: 'baseline' } })
      send({ type: 'end' })
    },
  })
  const [result, follow, workspace] = await Promise.all([
    client.call('session', 'list', { _request: {} }),
    client.stream('session', 'follow', { request: { address, assistantStream: true } }),
    client.stream('workspace', 'follow', {}),
  ])
  assert.deepEqual(result, { items: [] })
  assert.deepEqual(calls[0].body.payload, { args: { _request: {} } })
  assert.deepEqual(await Promise.all([collect(follow), collect(workspace)]), [
    [{ type: 'snapshot' }], [{ type: 'baseline' }],
  ])
  assert.deepEqual(frames.map(({ frame }) => [frame.endpoint, frame.payload]), [
    ['session/follow', { args: { request: { address, assistantStream: true } } }],
    ['workspace/follow', { args: {} }],
  ])
  assert.equal(exchanges.length, 1)
  assert.equal(exchanges[0].interactions, 'none')
  assert.ok(frames.every(item => item.peer === calls[0].peer))
})

test('interaction result uses the same answer Peer and its delivered event IDs', async t => {
  const { client, calls, exchanges, frames } = await fixture(t, {
    onRpc({ body }) {
      if (body.method === '$events/result') return { ok: true }
    },
    onStream({ send }) {
      send({ type: 'item', value: { type: 'ready', clientId: 'client-1', host: { home: '/home/fixture' } } })
      send({ type: 'item', value: { type: 'waterfall', event: 'approval/request', eventId: 'event-1', agentId: address.sessionId, request: { toolName: 'example' } } })
    },
  })
  await client.call('session', 'list', { _request: {} })
  const interaction = await client.openInteractions()
  assert.equal((await interaction.events.next()).value.type, 'ready')
  assert.equal((await interaction.events.next()).value.eventId, 'event-1')
  const outcome = { kind: 'result', value: 'allowed-once' }
  await assert.rejects(interaction.answer({ clientId: 'stale', eventId: 'event-1', outcome }), { code: 'dsh/interaction-unavailable' })
  await assert.rejects(interaction.answer({ clientId: 'client-1', eventId: 'unknown', outcome }), { code: 'dsh/interaction-unavailable' })
  assert.equal(await interaction.answer({ clientId: 'client-1', eventId: 'event-1', outcome }), undefined)
  assert.deepEqual(exchanges.map(peer => peer.interactions), ['none', 'answer'])
  assert.equal(frames[0].frame.endpoint, '$events')
  assert.deepEqual(frames[0].frame.payload, { args: {} })
  assert.equal(calls[1].peer, frames[0].peer)
  assert.notEqual(calls[1].peer, calls[0].peer)
  assert.equal(calls[1].url.pathname, '/api/$events/result')
  assert.deepEqual(calls[1].body.payload, { args: { clientId: 'client-1', eventId: 'event-1', outcome } })
  await interaction.events.return()
})

test('abort and iterator return cancel only their logical streams', async t => {
  const { client, exchanges, sockets, frames } = await fixture(t, {
    onStream({ send }) { send({ type: 'item', value: 'hello' }) },
  })
  const abort = new AbortController()
  const stream = await client.stream('workspace', 'follow', {}, abort.signal)
  assert.equal((await stream.next()).value, 'hello')
  const waiting = stream.next()
  const abortFrame = once(sockets[0], 'message')
  abort.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(JSON.parse((await abortFrame)[0].toString()).type, 'cancel')
  const another = await client.stream('workspace', 'follow', {})
  assert.equal((await another.next()).value, 'hello')
  const returnFrame = once(sockets[0], 'message')
  await another.return()
  assert.equal(JSON.parse((await returnFrame)[0].toString()).type, 'cancel')
  assert.equal(exchanges.length, 1)
  assert.deepEqual(frames.map(({ frame }) => frame.type), ['open', 'cancel', 'open', 'cancel'])
})

test('socket loss invalidates the Peer and the next operation exchanges again', async t => {
  const { client, exchanges, sockets } = await fixture(t, {
    onStream({ send }) { send({ type: 'item' }) },
  })
  const stream = await client.stream('workspace', 'follow', {})
  assert.deepEqual(await stream.next(), { done: false, value: undefined })
  const pending = stream.next()
  sockets[0].terminate()
  await assert.rejects(pending, { code: 'dsh/transport' })
  assert.deepEqual(await client.call('session', 'list', { _request: {} }), { items: [] })
  assert.equal(exchanges.length, 2)
  await client.close()
  await assert.rejects(client.call('session', 'list', { _request: {} }), { name: 'AbortError' })
})

test('an expired API Cookie is renewed on the next call without retrying the failed call', async t => {
  let first = true
  const { client, calls, exchanges } = await fixture(t, {
    onRpc({ response }) {
      if (first) response.writeHead(401).end()
      first = false
    },
  })
  await assert.rejects(client.call('session', 'list', { _request: {} }), { code: 'dsh/http', message: 'DSH API returned HTTP 401' })
  assert.equal(calls.length, 1)
  assert.deepEqual(await client.call('session', 'list', { _request: {} }), { items: [] })
  assert.equal(exchanges.length, 2)
})

test('propagates individual stream and unary business errors', async t => {
  const remoteError = { code: 'session/not-found', message: 'Session does not exist', details: { sessionId: address.sessionId } }
  const { client, exchanges } = await fixture(t, {
    onRpc: () => ({ ok: false, error: remoteError }),
    onStream({ send }) { send({ type: 'error', error: remoteError }) },
  })
  await assert.rejects(client.call('session', 'state', { request: { sessionId: address.sessionId } }), remoteError)
  const stream = await client.stream('session', 'follow', { request: { address } })
  await assert.rejects(stream.next(), remoteError)
  assert.equal(exchanges.length, 1)
})

test('rejects redirects to another authority without revealing the startup token', async t => {
  const { client, sockets } = await fixture(t, { location: 'http://127.0.0.1:1/api/remote.mux' })
  await assert.rejects(client.call('session', 'list', { _request: {} }), error => {
    assert.equal(error.code, 'dsh/protocol')
    assert.equal(error.message, 'Unexpected DSH /connect redirect')
    return true
  })
  assert.equal(sockets.length, 0)
})

test('discovers the default and recorded preset catalogs without creating or activating an Agent', async t => {
  const defaultScope = {preset:'default'}, coldScope = {preset:'cold'}, liveAgent = {id:'live',session:{}}
  const calls = []
  const services = {
    commands: { list(scope) { calls.push(['commands',scope]); return [{name:'permission',description:'Permission'}] } },
    agents: { get(id) { return id === 'live' ? liveAgent : undefined } },
    agentPresets: {
      async acquireScope(id) {
        const key = id === 'cold' ? coldScope : defaultScope
        calls.push(['lease',id])
        return {key, async [Symbol.asyncDispose]() { calls.push(['release',key]) }}
      },
      serviceFor(agent, name) { assert.equal(agent,liveAgent); assert.equal(name,'skills'); return undefined },
    },
    skills: { async list({scope,cwd}) {
      calls.push(['skills',scope,cwd])
      if (cwd === '/broken') throw new Error('Skill discovery is unavailable')
      return [{name:'review',description:'Review',invocation:{userInvocable:true}},
        {name:'internal',description:'Hidden',invocation:{userInvocable:false}}]
    } },
  }
  const {client} = await fixture(t,{services:{get:name=>services[name],workingDirectory:{defaultDirectory:'/default',get:()=>'/live'}}})
  const expected = {commands:[{name:'permission',description:'Permission'}],skills:[{name:'review',description:'Review'}]}
  assert.deepEqual(await client.discoverCatalog(undefined),expected)
  assert.deepEqual(await client.discoverCatalog({sessionId:'cold',cwd:'/cold',projections:{values:{agentPreset:'cold'}}}),expected)
  assert.deepEqual(await client.discoverCatalog({sessionId:'live',cwd:'/other'}),expected)
  assert.deepEqual(await client.discoverCatalog({sessionId:'broken',cwd:'/broken'}),{commands:expected.commands,skills:[]})
  assert.deepEqual(calls,[
    ['lease',undefined],['commands',defaultScope],['skills',defaultScope,'/default'],['release',defaultScope],
    ['lease','cold'],['commands',coldScope],['skills',coldScope,'/cold'],['release',coldScope],
    ['commands',liveAgent],['skills',liveAgent,'/live'],
    ['lease',undefined],['commands',defaultScope],['skills',defaultScope,'/broken'],['release',defaultScope],
  ])
})

test('process snapshots include only owned shell jobs and use non-consuming bounded output', async t => {
  const sessionId = address.sessionId
  const base = { owner: sessionId, kind: 'bash', label: 'sleep 1', output: { total: 0, earliest: 0 } }
  const rows = [
    { ...base, id: 'bash-running', status: 'running', output: { total: 5000, earliest: 100 } },
    { ...base, id: 'bash-stopping', status: 'stopping' },
    { ...base, id: 'bash-completed', status: 'completed', detail: 'exit code: 3; sandbox detail' },
    { ...base, id: 'pwsh-completed', kind: 'pwsh', label: 'Get-Location', status: 'completed', detail: 'exit code: 0', output: { total: 5000, earliest: 4990 } },
    { ...base, id: 'bash-killed', status: 'killed', detail: 'signal: SIGTERM' },
    { ...base, id: 'bash-failed', status: 'failed', detail: 'exit code: 2' },
    { ...base, id: 'bash-unreported', status: 'completed', detail: 'unknown exit' },
    { ...base, id: 'other-owner', owner: 'other-session', status: 'running' },
    { ...base, id: 'unowned', owner: undefined, status: 'running' },
    { ...base, id: 'workflow', kind: 'workflow', status: 'running' },
  ]
  const calls = []
  const jobs = {
    list(owner) {
      calls.push(['list', owner])
      return rows
    },
    readAt(id, offset, owner) {
      calls.push(['readAt', id, offset, owner])
      // The registry can return an overlapping chunk larger than the tail.
      return { chunks: [{ text: id === 'bash-running' ? 'x'.repeat(5000) + 'end' : 'retained' }] }
    },
    read() { assert.fail('The model cursor must stay untouched') },
    kill() { assert.fail('A list must not cancel any job') },
  }
  const { client, exchanges } = await fixture(t, { services: {
    get: name => name === 'jobs' ? jobs : undefined,
    sessionController: { resolveAgent() { assert.fail('A list must not activate an Agent') } },
  } })
  assert.deepEqual(await client.listProcesses(sessionId), [
    { jobId: 'bash-running', label: 'sleep 1', status: 'running', outputTail: 'x'.repeat(2045) + 'end' },
    { jobId: 'bash-stopping', label: 'sleep 1', status: 'stopping' },
    { jobId: 'bash-completed', label: 'sleep 1', status: 'completed', exitCode: 3 },
    { jobId: 'pwsh-completed', label: 'Get-Location', status: 'completed', exitCode: 0, outputTail: 'retained' },
    { jobId: 'bash-killed', label: 'sleep 1', status: 'killed' },
    { jobId: 'bash-failed', label: 'sleep 1', status: 'failed' },
    { jobId: 'bash-unreported', label: 'sleep 1', status: 'completed' },
  ])
  assert.deepEqual(calls, [
    ['list', sessionId], ['readAt', 'bash-running', 2952, sessionId], ['readAt', 'pwsh-completed', 4990, sessionId],
  ])
  assert.equal(exchanges.length, 0)
  await assert.rejects(client.listProcesses(sessionId, AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(client.listProcesses(''), TypeError)
})

test('process listing is empty when the optional Host job registry is unavailable', async t => {
  const { client, exchanges } = await fixture(t)
  assert.deepEqual(await client.listProcesses(address.sessionId), [])
  assert.equal(exchanges.length, 0)
})

test('exact Session lookup and workspace repair use the trusted Host without a listing or Agent activation', async () => {
  const live = { header: { id: 'live', cwd: '/project', createdAt: 100 } }
  const members = ['live']
  const calls = []
  const workspace = { path: '/project', sessionIds: members, async attachSession(id) { calls.push(['attach', id]); members.push(id) } }
  const services = {
    sessions: { get: id => id === 'live' ? live : undefined },
    agents: { get: id => id === 'live' ? { session: live, status: 'running' } : undefined },
    sessionPersistence: { async stat(id) {
      calls.push(['stat', id])
      if (id === 'cold' || id === 'child') return { header: { id, cwd: '/project', createdAt: 200,
        ...(id === 'child' ? { origin: 'subagent' } : {}) } }
    } },
    sessionProjections: { summaryKeys: () => ['sessionListMetadata'], snapshot(session, keys) {
      assert.equal(session, live)
      assert.deepEqual(keys, ['sessionListMetadata'])
      return { asOfSeq: 4, values: { sessionListMetadata: { blank: false, lastPromptAt: 150 } } }
    } },
    sessionProjectionCache: { cachedSnapshot: () => ({ asOfSeq: 0, values: { sessionListMetadata: { blank: true } } }) },
    workspaceRegistry: { get: id => id === 'workspace' ? workspace : undefined, archivedSessionIds: [], pinnedSessionIds: ['live'] },
  }
  const client = createDshClient({ ctx: { get: key => services[key] } })
  try {
    const found = await client.lookupSession('live')
    assert.equal(found.updatedAt, 150)
    assert.equal(found.running, true)
    assert.equal(found.pinned, true)
    assert.equal((await client.lookupSession('cold')).blank, true)
    assert.equal(await client.lookupSession('child'), undefined)
    assert.equal(await client.lookupSession('unknown'), undefined)
    await assert.rejects(client.ensureWorkspaceMembership({ workspaceId: 'workspace', sessionId: 'cold', cwd: '/other' }), { code: 'workspace/not-found' })
    const repair = { workspaceId: 'workspace', sessionId: 'cold', cwd: '/project' }
    await client.ensureWorkspaceMembership(repair)
    await client.ensureWorkspaceMembership(repair)
    assert.equal(client.sessionInWorkspaces('cold', ['workspace']), true)
    assert.deepEqual(calls, [['stat', 'cold'], ['stat', 'child'], ['stat', 'unknown'], ['attach', 'cold']])
  } finally { await client.close() }
})

test('cwd is an optional Host seam and changes the resolved Agent directory', async t => {
  const agent = { id: address.sessionId }
  const path = '/workspace/authorized'
  const calls = []
  const { client } = await fixture(t, { services: {
    sessionController: {
      async resolveAgent(id) {
        assert.equal(id, address.sessionId)
        calls.push('resolve')
        return { agent }
      },
    },
    workingDirectory: {
      async set(resolved, cwd, signal) {
        assert.equal(resolved, agent)
        assert.equal(cwd, path)
        assert.ok(signal instanceof AbortSignal)
        calls.push('set')
        return path
      },
    },
  } })
  assert.equal(await client.activateSession(address.sessionId), undefined)
  assert.equal(await client.setCwd(address.sessionId, path), path)
  assert.deepEqual(calls, ['resolve', 'resolve', 'set'])
  await assert.rejects(client.setCwd(address.sessionId, 'relative'), TypeError)
  assert.equal(createDshClient({ ctx: {} }).setCwd, undefined)
})

test('trusted Host branch uses the native Session controller and validates the event boundary', async t => {
  const calls = []
  const { client, exchanges } = await fixture(t, { services: {
    sessionController: {
      async fork(request) {
        calls.push(request)
        return { sessionId: 'session-child' }
      },
    },
  } })
  assert.equal(await client.forkSession(address.sessionId, 4), 'session-child')
  assert.deepEqual(calls, [{ sessionId: address.sessionId, atSeq: 4 }])
  await assert.rejects(client.forkSession('', 4), TypeError)
  await assert.rejects(client.forkSession(address.sessionId, -1), TypeError)
  assert.equal(exchanges.length, 0)
  assert.equal(createDshClient({ ctx: {} }).forkSession, undefined)
})

test('native model selection keeps Session and profile default mutations separate', async t => {
  const calls = []
  const selection = { provider: 'configured', model: 'model-a', reasoningEffort: 'high' }
  const agent = { model: { select: next => calls.push(['session', next]) } }
  const llm = {
    async resolveCallConfig(next) { calls.push(['validate', next]); return next },
    async resolveModelInfo() { return { context: { contextWindow: 100000 }, inputModalities: ['text'], privateData: 'ignored' } },
  }
  let saved = { provider: 'configured', model: 'old-model' }
  const defaultModel = { currentSelection: () => saved }
  const { client, exchanges } = await fixture(t, {
    onRpc({ body }) {
      if (body.method === 'settings/describe') return { ok: true, value: { writable: true, namespaces: [{ ns: 'agent-default-model', revision: 7 }] } }
      assert.equal(body.method, 'settings/mutate')
      assert.deepEqual(body.payload.args, { ns: 'agent-default-model', expectedRevision: 7, ops: [
        { op: 'set', path: ['provider'], value: selection.provider },
        { op: 'set', path: ['model'], value: selection.model },
        { op: 'set', path: ['reasoningEffort'], value: selection.reasoningEffort },
      ] })
      saved = selection
      calls.push(['default', saved])
      return { ok: true, value: { ns: 'agent-default-model', revision: 8, value: saved } }
    },
    services: {
      get: name => ({ llm, agentDefaultModel: defaultModel })[name],
      sessionController: {
        async modelCatalog() { return { groups: [{ id: 'configured', models: [{ id: 'model-a', reasoning: { efforts: [{ id: 'high' }] } }] }] } },
        async resolveAgent(id) { assert.equal(id, address.sessionId); return { agent } },
      },
    },
  })
  assert.deepEqual(await client.selectSessionModel(address.sessionId, selection), selection)
  assert.deepEqual(calls, [['validate', selection], ['session', selection]])
  assert.deepEqual(await client.saveDefaultModel(selection), selection)
  assert.deepEqual(calls, [['validate', selection], ['session', selection], ['validate', selection], ['default', selection]])
  await assert.rejects(client.selectSessionModel(address.sessionId, { ...selection, provider: 'unknown' }), { status: 400 })
  await assert.rejects(client.saveDefaultModel({ ...selection, reasoningEffort: 'unsupported' }), { status: 400 })
  assert.equal(calls.length, 4)
  assert.equal((await client.describeModel('configured', 'model-a')).privateData, undefined)
  assert.equal(exchanges.length, 1)
})
