import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createConversations } from '../src/conversations.mjs'

function channel(signal) {
  const queue = []
  let wake
  signal.addEventListener('abort', () => wake?.(), { once: true })
  return {
    push(value) { queue.push(value); wake?.() },
    async *[Symbol.asyncIterator]() {
      while (!signal.aborted) {
        if (queue.length) yield queue.shift()
        else await new Promise(resolve => { wake = resolve })
      }
    },
  }
}

function event(seq, type, data, surfaceOp) {
  return { type: 'event', event: { seq, time: 1000 + seq, type, data, ...(surfaceOp ? { surfaceOp } : {}) } }
}
function user(seq, text) {
  return event(seq, 'user/message', { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, 'append')
}
function assistant(seq, text, reasoning) {
  const content = reasoning === undefined ? [] : [{ type: 'reasoning', text: reasoning }]
  if (text) content.push({ type: 'text', text })
  return event(seq, 'assistant/message', { turn: 1, step: 1, message: { id: `m${seq}`, role: 'assistant', source: { kind: 'model', provider: 'test', model: 'test' }, content }, stream: [] }, 'append')
}

function fixture(laterEvents = [], activeAttempt, todos, interactions) {
  const calls = []
  const streams = []
  const emitted = []
  const controller = new AbortController()
  const connection = { id: 'phone', signal: controller.signal, emit: frame => emitted.push(frame) }
  const device = { id: 'device-one' }
  const rows = [
    { sessionId: 'web-id', cwd: '/projects/a', updatedAt: 1200, agentAvailable: true,
      blank: false, running: false, projections: { values: { title: 'Web conversation' } } },
    { sessionId: 'internal', origin: 'subagent', cwd: '/projects/a' },
  ]
  const history = [event(0, 'turn/start', { turn: 1 }), user(1, 'Web prompt'),
    event(2, 'user/message', { id: 'hidden', role: 'user', source: { kind: 'context' }, content: [{type:'text', text:'Hidden context'}] }, 'append'),
    assistant(3, 'Web response'), event(4, 'turn/end', { turn: 1, reason: {kind:'completed'} }), ...laterEvents]
  let cursor = history.at(-1).event.seq
  const accepted = new Set()
  const sessionMarks = { archived: new Set(), pinned: new Set() }
  const turnRunning = () => history.findLast(({event})=>['turn/start','turn/end'].includes(event.type))?.event.type === 'turn/start'
  const state = { cursor, running: turnRunning(), active: true, queue: [], pendingInput: [] }
  function page(request) {
    if (request.address.sessionId !== 'web-id') return { cursor: -1, records: [], hasMore: false }
    const throughSeq = request.throughSeq ?? cursor
    const end = Math.min(throughSeq + 1, request.beforeSeq ?? throughSeq + 1)
    let count = 0
    let start = 0
    for (let seq = end - 1; seq >= 0; seq--) {
      if (['user/message', 'assistant/message'].includes(history[seq].event.type) && ++count >= request.maxMessages) {
        start = seq
        break
      }
    }
    return { cursor: throughSeq, records: history.slice(start, end), hasMore: start > 0 }
  }
  const dsh = {
    sessionMarks: () => sessionMarks,
    async call(namespace, method, args) {
      if (namespace === 'workspace') {
        assert.ok(['archiveSession', 'unarchiveSession'].includes(method))
        calls.push([method, args])
        const { sessionId } = args.request
        if (method === 'archiveSession') {
          if (state.running) throw Object.assign(new Error('Session active'), { code: 'workspace/session-active' })
          sessionMarks.archived.add(sessionId)
          sessionMarks.pinned.delete(sessionId)
        } else sessionMarks.archived.delete(sessionId)
        return { archivedSessionIds: [...sessionMarks.archived, 'private-dsh-id'] }
      }
      assert.equal(namespace, 'session')
      calls.push([method, args])
      if (method === 'list') { assert.deepEqual(args, { _request: {} }); return { items: rows } }
      const { request } = args
      if (method === 'events') return page(request)
      if (method === 'state') return request.sessionId === 'web-id' ? state : {cursor:-1, running:false, queue:[]}
      if (method === 'prompt') {
        if (!accepted.has(request.requestId)) {
          accepted.add(request.requestId)
          state.queue = [{ id: 'transport-message', rpcId: request.requestId, placement:'queued', content:request.content }]
        }
        return { accepted: true }
      }
      if (method === 'cancel') return { accepted: true }
      if (method === 'create') {
        assert.ok(request.workspaceId === 'workspace-a' || request.workspaceId === undefined && request.cwd === '/projects/a')
        rows.push({sessionId:request.sessionId, cwd:'/projects/a', updatedAt:1200, blank:true, running:false})
        return { sessionId: request.sessionId }
      }
      if (method === 'rename') {
        const row = rows.find(item => item.sessionId === request.sessionId)
        if (row) row.projections = { values: { ...row.projections?.values, title: request.title } }
        return { title: request.title, seq: 5 }
      }
      throw new Error(`Unexpected call ${method}`)
    },
    stream(namespace, method, {request}, signal) {
      assert.equal(namespace, 'session'); assert.equal(method, 'follow')
      assert.equal(request.activate, true); assert.equal(request.assistantStream, true)
      const id = request.address.sessionId
      const stream = channel(signal)
      streams.push({id, stream, signal, request})
      stream.push({type:'snapshot', ...page(request),
        header:{id, cwd:'/projects/a', createdAt:1000},
        projections: { values: { title:'Web conversation', ...(todos === undefined ? {} : { todos }) } },
        ...(activeAttempt && id === 'web-id' ? { assistantStream: { revision: 1, activeAttempt } } : {}) })
      return stream
    },
    async setCwd(id, cwd) { assert.equal(id, 'web-id'); return cwd },
  }
  const workspace = { async resolveCwd(path) { assert.ok(path === undefined || path === '/projects/a'); return {cwd:'/projects/a', workspaceId:'workspace-a'} } }
  const adapter = createConversations({ dsh, workspace, interactions })
  const request = {profile:'office', device, connection, signal:controller.signal}
  function advanceOpening(newEvents, nextTodos) {
    history.push(...newEvents)
    cursor = history.at(-1).event.seq
    state.cursor = cursor
    state.running = turnRunning()
    todos = nextTodos
  }
  return { adapter, calls, streams, emitted, controller, request, accepted, workspace, dsh, sessionMarks, advanceOpening,
    rpc: (method,params={}) => adapter.rpc({...request,method,params}),
    http:(path,params={}) => adapter.http({...request,method:'GET',path,query:new URLSearchParams(params)}) }
}

async function until(predicate) {
  for (let i=0; i<50; i++) {
    if (predicate()) return
    await delay(2)
  }
  assert.fail('Expected asynchronous event did not arrive')
}

test('Office main entry creates one durable Bot Chat and resumes it across device requests', async () => {
  const f = fixture()
  const params = { title: 'Bot Chat', hidden: true, follow_profile_config: true, profile: 'office', request_id: 'open-one', source: 'gui' }
  try {
    const first = await f.rpc('session.create', params)
    assert.ok(first.session_id)
    const second = await f.adapter.rpc({ ...f.request, device: { id: 'device-two' }, method: 'session.create', params: { ...params, request_id: 'open-two' } })
    assert.equal(second.session_id, first.session_id)
    assert.equal(f.calls.filter(([method]) => method === 'create').length, 1)
    assert.deepEqual(f.calls.find(([method]) => method === 'create')[1].request, { cwd: '/projects/a', sessionId: first.session_id })
    assert.equal((await f.adapter.canonicalSession('office', f.request.signal)).id, first.session_id)
    assert.equal((await f.adapter.canonicalSession('other', f.request.signal)), undefined)
    assert.ok(!(await f.http('/api/sessions')).sessions.some(row => row.id === first.session_id))
    assert.equal((await f.http(`/api/sessions/${first.session_id}`)).hidden, 1)
    assert.ok((await f.http('/api/sessions', { include_hidden: 'true' })).sessions.some(row => row.id === first.session_id))
    const restarted = createConversations({ dsh: f.dsh, workspace: f.workspace })
    try {
      assert.equal((await restarted.canonicalSession('office', f.request.signal)).resolved_id, first.session_id)
      const reopened = await restarted.rpc({ ...f.request, method: 'session.create', params: { ...params, request_id: 'after-restart' } })
      assert.equal(reopened.session_id, first.session_id)
      assert.equal(f.calls.filter(([method]) => method === 'create').length, 1)
    } finally { await restarted.close() }
    await assert.rejects(f.rpc('session.create', { ...params, title: 'Unsupported hidden chat' }), /Only ordinary workspace conversations/)
  } finally { await f.adapter.close() }
})

test('Office applies an explicitly configured default on idle reopen, preserving the same Session', async () => {
  const f = fixture()
  const params = { title: 'Bot Chat', hidden: true, follow_profile_config: true, profile: 'office', request_id: 'open-one', source: 'gui' }
  try {
    const first = await f.rpc('session.create', params)
    const target = '/projects/b'
    f.workspace.resolveConfiguredDefault = async () => target
    const changes = []
    const originalCall = f.dsh.call
    f.dsh.setCwd = async (sessionId, cwd) => {
      assert.equal(sessionId, first.session_id)
      const item = (await originalCall('session', 'list', { _request: {} })).items.find(row => row.sessionId === sessionId)
      item.projections.values.workingDirectory = cwd
      changes.push(cwd)
      return cwd
    }
    let busy = true
    f.dsh.call = async (namespace, method, args) => {
      if (method === 'state' && args.request.sessionId === first.session_id && busy) return { cursor: -1, running: true, queue: [] }
      return originalCall(namespace, method, args)
    }
    const reopen = () => f.rpc('session.resume', { session_id: first.session_id })
    assert.equal((await reopen()).info.cwd, '/projects/a')
    assert.deepEqual(changes, [])
    busy = false
    assert.equal((await reopen()).info.cwd, target)
    assert.deepEqual(changes, [target])
    assert.equal((await reopen()).session_id, first.session_id)
    assert.deepEqual(changes, [target])
    assert.equal((await f.http(`/api/sessions/${first.session_id}`)).cwd, target)
    assert.equal(f.calls.filter(([method]) => method === 'create').length, 1)
  } finally { await f.adapter.close() }
})

test('lists actual DSH SessionIds and projects fixed-cut paged history to REST and snapshot shapes', async () => {
  const f = fixture()
  try {
    const list = await f.http('/api/sessions')
    assert.deepEqual(list.sessions.map(row=>row.id), ['web-id'])
    assert.equal(list.sessions[0].profile, 'office')
    const detail = await f.http('/api/sessions/web-id')
    assert.equal(detail.id, 'web-id')
    assert.equal(typeof detail.archived, 'number')
    const page = await f.http('/api/sessions/web-id/messages', {limit:'1',offset:'1',order:'asc'})
    assert.equal(page.messages[0].content,'Web response')
    assert.equal(page.messages[0].id,4)
    assert.equal(page.messages[0].message_uid,'m3')
    assert.equal(page.pagination.returned,1)
    const latest = await f.http('/api/sessions/web-id/messages', {limit:'2'})
    assert.deepEqual(latest.messages.map(row=>row.content), ['Web prompt','Web response'])
    assert.equal(latest.pagination.order,'latest')
    assert.deepEqual((await f.http('/api/sessions/web-id/messages', {order:'desc'})).messages.map(row=>row.content), ['Web response','Web prompt'])
    assert.deepEqual((await f.http('/api/sessions/web-id/messages', {order:'oldest'})).messages.map(row=>row.content), ['Web prompt','Web response'])
    assert.deepEqual((await f.rpc('session.history',{session_id:'web-id'})).messages.map(row=>row.text), ['Web prompt','Web response'])
    const snapshot = await f.rpc('session.resume',{session_id:'web-id',display_projection:true})
    assert.equal(snapshot.session_id,'web-id')
    assert.equal(snapshot.stored_session_id,'web-id')
    assert.deepEqual(snapshot.messages.map(row=>row.text), ['Web prompt','Web response'])
    assert.deepEqual(snapshot.display_messages.map(row=>row.text), ['Web prompt','Web response'])
    assert.equal(snapshot.info.desktop_protocol,'hermes-gateway-v1')
    assert.equal(snapshot.revision,5)
    await assert.rejects(f.rpc('session.resume',{session_id:'internal'}), {status:404})
    assert.equal(await f.rpc('session.delete',{session_id:'web-id'}),undefined)
  } finally { await f.adapter.close() }
})

test('Hermes archive PATCH updates DSH and the archive feed without losing history', async () => {
  const f = fixture()
  const path = '/api/sessions/web-id'
  const patch = (body, overrides) => f.adapter.http({ ...f.request, method: 'PATCH', path, body, ...overrides })
  f.sessionMarks.pinned.add('web-id')
  try {
    const snapshot = await f.http(`${path}/mutation-snapshot`)
    assert.deepEqual(snapshot, { exists: true, runtime_generation: 1, runtime_revision: 5, session_id: 'web-id' })
    const request = { archived: true, expected_revision: snapshot.runtime_revision, request_id: 'archive-android', profile: 'office' }
    const [archived, duplicate] = await Promise.all([patch(request), patch(request)])
    assert.deepEqual(archived, { ok: true, archived: true, session_id: 'web-id', revision: 5, execution_generation: 1 })
    assert.deepEqual(duplicate, archived)
    assert.deepEqual(f.calls.filter(([method]) => method === 'archiveSession'), [['archiveSession', { request: { sessionId: 'web-id' } }]])
    assert.deepEqual((await f.http('/api/sessions')).sessions, [])
    const archivedPage = await f.http('/api/sessions', { archived: 'include', limit: '1' })
    assert.equal(archivedPage.total, 1)
    assert.deepEqual(archivedPage.sessions.map(row => [row.id, row.archived, row.pinned]), [['web-id', true, false]])
    assert.equal((await f.http('/api/sessions', { archived: 'only', offset: '1' })).total, 1)
    assert.equal((await f.http(path)).archived, 1)
    assert.equal((await f.http(`${path}/messages`)).messages.at(-1).content, 'Web response')
    assert.equal((await f.rpc('session.list')).sessions.length, 0)
    assert.equal((await f.rpc('session.list', { archived: 'include' })).sessions[0].archived, true)

    assert.equal((await patch({ archived: false, expected_revision: 5, request_id: 'restore-android' })).archived, false)
    assert.equal((await f.http('/api/sessions')).sessions[0].id, 'web-id')
    await patch(request)
    assert.equal((await f.http(path)).archived, 0)
    assert.equal(f.calls.filter(([method]) => method === 'archiveSession').length, 1)
    f.sessionMarks.archived.add('web-id') // DSH Web archived the session independently.
    assert.equal((await f.http('/api/sessions', { archived: 'only' })).sessions[0].archived, true)
  } finally { await f.adapter.close() }
})

test('archive PATCH enforces session scope, mutation identity and DSH activity rules', async () => {
  const f = fixture([event(5, 'turn/start', { turn: 2 })])
  const path = '/api/sessions/web-id'
  const patch = (body, overrides) => f.adapter.http({ ...f.request, method: 'PATCH', path, body, ...overrides })
  const request = { archived: true, expected_revision: 6, request_id: 'archive-android' }
  try {
    await assert.rejects(patch({ ...request, archived: 'true' }), { status: 400 })
    await assert.rejects(patch({ ...request, archived: true, hidden: true }), { status: 400 })
    await assert.rejects(patch({ ...request, expected_revision: 4 }), { status: 409, message: 'revision_conflict' })
    await assert.rejects(patch(request, { path: '/api/sessions/internal' }), { status: 404 })
    await assert.rejects(patch(request, { device: { id: 'denied', workspaceIds: [] } }), { status: 404 })
    await assert.rejects(patch(request), { status: 409, message: 'session_busy' })
    assert.equal((await f.http(path)).archived, 0)
    f.advanceOpening([event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } })])
    assert.equal((await patch({ ...request, expected_revision: 7 })).archived, true)
    await assert.rejects(patch({ ...request, archived: false, expected_revision: 7 }), { status: 409 })
    assert.equal((await patch({ archived: false })).archived, false)
  } finally { await f.adapter.close() }
})

test('pages backwards from the newest messages while the APK can prepend each older page', async () => {
  const f = fixture([user(5, 'Second prompt'), assistant(6, 'Second response'),
    user(7, 'Newest prompt'), assistant(8, 'Newest response')])
  try {
    const path = '/api/sessions/web-id/messages'
    const newest = await f.http(path, {limit:'3',offset:'0',order:'latest'})
    const older = await f.http(path, {limit:'3',offset:'2',order:'latest'})
    assert.deepEqual(newest.pagination, {limit:3,offset:0,order:'latest',returned:3})
    assert.deepEqual(older.pagination, {limit:3,offset:2,order:'latest',returned:3})
    assert.deepEqual(newest.messages.map(row=>row.id), [7,8,9])
    const overlap = older.messages.findIndex(row=>row.id === newest.messages[0].id)
    assert.equal(overlap, 2)
    const merged = [...older.messages.slice(0, overlap), ...newest.messages]
    assert.deepEqual(merged.map(row=>row.id), [4,6,7,8,9])
    assert.deepEqual((await f.http(path, {limit:'3',offset:'5',order:'latest'})).messages.map(row=>row.id), [2])
    assert.deepEqual((await f.http(path, {limit:'3',offset:'6',order:'latest'})).messages, [])
    assert.deepEqual((await f.http(path, {limit:'3'})).messages.map(row=>row.id), [7,8,9])
  } finally { await f.adapter.close() }
})

test('streams actual DSH incremental events, deduplicates accepted prompts and reattaches without cancelling', async () => {
  const f = fixture()
  try {
    const snap = await f.rpc('session.resume',{session_id:'web-id'})
    const p = {session_id:'web-id', text:'Mobile prompt', submission_id:'sub1'}
    const beforePrompt = f.calls.length
    const [first, second] = await Promise.all([f.rpc('prompt.submit',p), f.rpc('prompt.submit',p)])
    assert.deepEqual(f.calls.slice(beforePrompt).map(([method]) => method), ['prompt'])
    assert.deepEqual(first, second)
    assert.equal(first.ref.session_id,'web-id')
    assert.equal(first.status,'queued')
    assert.equal(f.accepted.size,1)
    assert.equal(f.calls.filter(([method])=>method==='prompt').length,1)
    await assert.rejects(f.rpc('prompt.submit',{...p,text:'Other'}),{status:409})
    await assert.rejects(f.rpc('prompt.submit',{...p,attachments:['file']}),{status:400})
    const stream = f.streams[0].stream
    stream.push(event(5,'turn/start',{turn:2}))
    stream.push(user(6,'Mobile prompt'))
    stream.push({type:'assistant-stream',frame:{type:'start',attemptId:'attempt',revision:1,turn:2,step:1}})
    stream.push({type:'assistant-stream',frame:{type:'chunk',attemptId:'attempt',revision:2,index:0,chunk:{type:'text-delta',index:0,text:'Hello'}}})
    stream.push(assistant(7,'Hello world'))
    stream.push(event(8,'turn/end',{turn:2,reason:{kind:'completed'}}))
    await until(()=>f.emitted.some(frame=>frame.type==='message.complete'))
    assert.deepEqual(f.emitted.filter(frame=>frame.type==='message.delta').map(frame=>frame.payload.text),['Hello',' world'])
    assert.equal(f.emitted.find(frame=>frame.type==='message.complete').payload.text,'Hello world')
    const replay = await f.rpc('session.events.since',{session_id:'web-id',last_sequence:0,replay_epoch:snap.replay_epoch})
    assert.equal(replay.snapshot_required,false)
    assert.deepEqual(replay.events,f.emitted)
    await f.rpc('session.detach',{session_id:'web-id',subscription_id:snap.subscription_id})
    assert.equal(f.streams[0].signal.aborted,true)
    assert.equal(f.calls.filter(([method])=>method==='cancel').length,0)
    const resumed = await f.rpc('session.resume',{session_id:'web-id'})
    assert.notEqual(resumed.replay_epoch,snap.replay_epoch)
    const gap = await f.rpc('session.events.since',{session_id:'web-id',last_sequence:0,replay_epoch:snap.replay_epoch})
    assert.equal(gap.snapshot_required,true)
  } finally { await f.adapter.close() }
})

test('streams tool calls with their arguments and preserves them in event replay', async () => {
  const f = fixture()
  try {
    const session = { session_id: 'web-id' }
    const snapshot = await f.rpc('session.resume', session)
    const { stream } = f.streams[0]
    const args = { command: 'printf HERMES_TOOL_TEST', timeout: 10 }
    stream.push(event(5, 'turn/start', { turn: 2 }))
    stream.push(event(6, 'tool/call', { turn: 2, step: 1, callId: 'call-bash', name: 'bash', arguments: JSON.stringify(args) }))
    stream.push(event(7, 'tool/result', { turn: 2, step: 1, message: {
      id: 'result-bash', role: 'tool', source: { kind: 'tool', callId: 'call-bash' }, toolCallId: 'call-bash',
      content: [{ type: 'text', text: 'HERMES_TOOL_TEST' }],
    } }, 'append'))
    await until(() => f.emitted.some(frame => frame.type === 'tool.complete'))
    const [start, complete] = f.emitted.filter(frame => ['tool.start', 'tool.complete'].includes(frame.type))
    assert.equal(start.payload.tool_id, 'call-bash')
    assert.equal(start.payload.name, 'bash')
    assert.deepEqual(start.payload.args, args)
    assert.deepEqual(complete.payload.args, args)
    assert.equal(complete.payload.result_text, 'HERMES_TOOL_TEST')
    const replay = await f.rpc('session.events.since', { ...session, last_sequence: start.seq - 1, replay_epoch: snapshot.replay_epoch })
    assert.ok(replay.events.includes(start))
    assert.ok(replay.events.includes(complete))
  } finally { await f.adapter.close() }
})

test('reattaches to a running tool with its original arguments until the result arrives', async () => {
  const raw = '{ "command": '
  const result = { id: 'tool-error', role: 'tool', source: { kind: 'tool', callId: 'call-running' },
    toolCallId: 'call-running', isError: true, content: [{ type: 'text', text: 'Invalid arguments' }] }
  const f = fixture([
    event(5, 'turn/start', { turn: 2 }),
    event(6, 'tool/call', { turn: 2, step: 1, callId: 'call-running', name: 'bash', arguments: raw }),
  ])
  try {
    const snapshot = await f.rpc('session.resume', { session_id: 'web-id' })
    assert.equal(snapshot.running, true)
    await until(() => f.emitted.some(frame => frame.type === 'tool.start'))
    const start = f.emitted.find(frame => frame.type === 'tool.start')
    assert.deepEqual(start.payload, { tool_id: 'call-running', name: 'bash', args: { arguments: raw } })
    const { stream } = f.streams[0]
    stream.push(event(7, 'tool/result', { message: result }, { op: 'replace', startSeq: 5, endSeq: 5 }))
    stream.push(event(8, 'tool/result', { message: result }, 'append'))
    await until(() => f.emitted.some(frame => frame.type === 'tool.complete'))
    const results = f.emitted.filter(frame => frame.type === 'tool.complete')
    assert.equal(results.length, 1)
    assert.deepEqual(results[0].payload.args, start.payload.args)
    assert.equal(results[0].payload.result_text, 'Invalid arguments')
  } finally { await f.adapter.close() }
})

test('restores a single tool card with arguments in REST pages and canonical history', async () => {
  const args = { command: 'printf HISTORICAL_TOOL' }
  const result = { id: 'result-bash', role: 'tool', source: { kind: 'tool', callId: 'call-bash' },
    toolCallId: 'call-bash', content: [{ type: 'text', text: 'HISTORICAL_TOOL' }] }
  const entry = event(7, 'tool/result', { turn: 2, step: 1, message: result }, 'append')
  entry.event.sourceEventSeqs = [5]
  const f = fixture([
    event(5, 'tool/call', { turn: 2, step: 1, callId: 'call-bash', name: 'bash', arguments: JSON.stringify(args) }),
    assistant(6, 'Earlier step'), entry,
    event(8, 'tool/result', { turn: 2, step: 1, message: { ...result, id: 'replacement-result' } }, { op: 'replace', startSeq: 7, endSeq: 7 }),
    assistant(9, 'Done'),
  ])
  try {
    const path = '/api/sessions/web-id/messages'
    const latest = await f.http(path, { limit: '2' })
    assert.deepEqual(latest.messages.map(row => row.id), [8, 10])
    const [tool] = latest.messages
    assert.equal(tool.role, 'tool')
    assert.equal(tool.tool_call_id, 'call-bash')
    assert.equal(tool.tool_name, 'bash')
    assert.deepEqual(tool.tool_calls, [{ id: 'call-bash', type: 'function', function: { name: 'bash', arguments: args } }])
    assert.equal(tool.content, 'HISTORICAL_TOOL')
    assert.ok(f.calls.some(([method, { request }]) => method === 'events' && request.beforeSeq === 6))
    const previous = await f.http(path, { limit: '2', offset: '1' })
    assert.deepEqual(previous.messages.map(row => row.id), [7, 8])
    assert.deepEqual(previous.messages[1], tool)
    const session = { session_id: 'web-id' }
    const snapshot = await f.rpc('session.resume', { ...session, display_projection: true })
    const expected = { role: 'tool', row_id: 8, timestamp: 1.007, name: 'bash', args,
      tool_call_id: 'call-bash', content: 'HISTORICAL_TOOL' }
    for (const rows of [snapshot.messages, snapshot.display_messages, (await f.rpc('session.history', { ...session, limit: 2 })).messages]) {
      assert.deepEqual(rows.filter(row => row.role === 'tool'), [expected])
    }
  } finally { await f.adapter.close() }
})

test('resume and REST read a bounded recent window and honor omitted history flags', async () => {
  const history = Array.from({length: 600}, (_, index) => index % 2 ? assistant(index + 5, `reply ${index}`) : user(index + 5, `prompt ${index}`))
  const f = fixture(history)
  try {
    const session = {session_id:'web-id'}
    const snapshot = await f.rpc('session.resume', session)
    assert.equal(snapshot.messages.length, 100)
    assert.equal(snapshot.messages[0].row_id, 506)
    assert.equal(snapshot.messages.at(-1).text, 'reply 599')
    assert.equal('display_messages' in snapshot, false)
    assert.equal(f.calls.filter(([method]) => method === 'events').length, 0)
    const deferred = await f.rpc('session.resume', {...session,defer_history:true})
    assert.deepEqual(deferred.messages, [])
    assert.equal(deferred.messages_omitted, true)
    assert.equal(f.streams.at(-1).request.maxMessages, 1)
    const omitted = await f.rpc('session.resume', {...session,omit_messages:true})
    assert.deepEqual(omitted.messages, [])
    assert.equal(omitted.messages_omitted, true)
    const lazy = await f.rpc('session.resume', {...session,defer_history:true,omit_messages:false,display_projection:true})
    assert.equal(lazy.messages.length, 100)
    assert.deepEqual(lazy.display_messages, lazy.messages)
    assert.equal(lazy.messages_omitted, undefined)
    assert.equal(f.calls.filter(([method]) => method === 'events').length, 0)
    const path = '/api/sessions/web-id/messages'
    let before = f.calls.length
    assert.deepEqual((await f.http(path,{limit:'3',offset:'2'})).messages.map(row => row.id), [601,602,603])
    const reads = f.calls.slice(before).filter(([method]) => method === 'events')
    assert.equal(reads.length, 1)
    assert.equal(reads[0][1].request.maxMessages, 5)
    before = f.calls.length
    assert.deepEqual((await f.http(path,{limit:'3',offset:'2',order:'asc'})).messages.map(row => row.id), [6,7,8])
    assert.equal(f.calls.slice(before).filter(([method]) => method === 'events').length, 2)
    before = f.calls.length
    await assert.rejects(f.http(path,{limit:'501'}), {status:400})
    assert.equal(f.calls.slice(before).filter(([method]) => method === 'events').length, 0)
  } finally { await f.adapter.close() }
})

test('a resumed active turn reconciles committed steps outside the recent window', async () => {
  const old = Array.from({length: 200}, (_, index) => user(index + 5, `old ${index}`))
  const start = event(205, 'turn/start', {turn:2})
  const committed = Array.from({length: 120}, (_, index) => assistant(index + 206, `part${index};`))
  const attempt = {attemptId:'resumed',startedAfterSeq:325,turn:2,step:121,nextIndex:1,
    stream:[{type:'text-chunks',index:0,time0:1000,dt:[0],texts:['new']}]}
  const f = fixture([...old,start,...committed],attempt)
  try {
    const snap = await f.rpc('session.resume',{session_id:'web-id'})
    assert.equal(snap.running,true)
    assert.equal(snap.messages.length,100)
    const reads = f.calls.filter(([method]) => method === 'events')
    assert.equal(reads.length,1)
    assert.equal(reads[0][1].request.throughSeq,325)
    const {stream} = f.streams[0]
    stream.push(assistant(326,'new result'))
    stream.push(event(327,'turn/end',{turn:2,reason:{kind:'completed'}}))
    await until(() => f.emitted.some(frame => frame.type === 'message.complete'))
    const complete = f.emitted.find(frame => frame.type === 'message.complete').payload
    assert.equal(complete.text,committed.map((_,index) => `part${index};`).join('') + 'new result')
    assert.deepEqual(f.emitted.filter(frame => frame.type === 'message.delta').map(frame => frame.payload.text),['new',' result'])
  } finally { await f.adapter.close() }
})

test('committed model reasoning stays separate from text in REST and canonical history', async () => {
  const f = fixture([user(5, 'Question'), assistant(6, 'Answer', 'Visible reasoning'), assistant(7, '', 'Reasoning-only step')])
  try {
    const latest = await f.http('/api/sessions/web-id/messages', {order:'latest',limit:'3'})
    assert.deepEqual(latest.messages.map(row=>row.content), ['Question','Answer',''])
    assert.equal(latest.messages[1].reasoning_content, 'Visible reasoning')
    assert.equal(latest.messages[2].reasoning_content, 'Reasoning-only step')
    const snapshot = await f.rpc('session.resume',{session_id:'web-id',display_projection:true})
    assert.equal(snapshot.messages.find(row=>row.row_id===7).reasoning, 'Visible reasoning')
    assert.equal(snapshot.display_messages.at(-1).reasoning, 'Reasoning-only step')
    assert.equal(snapshot.display_messages.at(-1).text, '')
  } finally { await f.adapter.close() }
})

test('replays active model reasoning on attach and streams live reasoning without duplicating chunks', async () => {
  const attempt = {attemptId:'thinking-attempt',startedAfterSeq:5,turn:2,step:1,nextIndex:2,
    stream:[{type:'reasoning-chunks',index:0,time0:1000,dt:[0,1],texts:['Think ','first']}]}
  const f = fixture([event(5,'turn/start',{turn:2})], attempt)
  try {
    const snap = await f.rpc('session.resume',{session_id:'web-id'})
    const stream = f.streams[0].stream
    const delta = (index,text) => ({type:'assistant-stream',frame:{type:'chunk',attemptId:attempt.attemptId,revision:2+index,index,chunk:{type:'reasoning-delta',index:0,text}}})
    stream.push(delta(1,'first')) // retransmitted frame already covered by reconnect baseline
    stream.push(delta(2,'; compare'))
    await until(()=>f.emitted.some(frame=>frame.type==='reasoning.delta'&&frame.payload.text==='; compare'))
    assert.deepEqual(f.emitted.filter(frame=>frame.type==='reasoning.delta').map(frame=>frame.payload.text),['Think ','first','; compare'])
    assert.ok(!f.emitted.some(frame=>frame.type==='message.delta'))
    stream.push({type:'assistant-stream',frame:{type:'chunk',attemptId:attempt.attemptId,revision:5,index:3,chunk:{type:'text-delta',index:1,text:'Answer'}}})
    stream.push(assistant(6,'Answer','Think first; compare; done'))
    stream.push(event(7,'turn/end',{turn:2,reason:{kind:'completed'}}))
    await until(()=>f.emitted.some(frame=>frame.type==='message.complete'))
    assert.deepEqual(f.emitted.filter(frame=>frame.type==='reasoning.delta').map(frame=>frame.payload.text),['Think ','first','; compare','; done'])
    const complete = f.emitted.find(frame=>frame.type==='message.complete').payload
    assert.equal(complete.text,'Answer')
    assert.equal(complete.reasoning,'Think first; compare; done')
    const replay = await f.rpc('session.events.since',{session_id:'web-id',last_sequence:0,replay_epoch:snap.replay_epoch})
    assert.deepEqual(replay.events, f.emitted)
  } finally { await f.adapter.close() }
})

test('delivers the todo projection in a replayable notification after session.resume', async () => {
  const todos = [{content:'Inspect the task protocol',status:'completed'}]
  const f = fixture([], undefined, todos)
  try {
    const snapshot = await f.rpc('session.resume',{session_id:'web-id'})
    assert.equal(snapshot.last_sequence,0)
    assert.equal(f.emitted.some(frame=>frame.type==='todo.updated'),false)
    await until(()=>f.emitted.some(frame=>frame.type==='todo.updated'))
    const [notification] = f.emitted.filter(frame=>frame.type==='todo.updated')
    assert.equal(notification.session_id,'web-id')
    assert.equal(notification.seq,1)
    assert.equal(notification.replay_epoch,snapshot.replay_epoch)
    assert.equal(notification.payload.revision,5)
    assert.deepEqual(snapshot.todo_state,notification.payload)
    const [{id,...item}] = notification.payload.todos
    assert.equal(typeof id,'string')
    assert.ok(id.trim())
    assert.deepEqual([item],todos)
    const replay = await f.rpc('session.events.since',{session_id:'web-id',last_sequence:0,replay_epoch:snapshot.replay_epoch})
    assert.equal(replay.snapshot_required,false)
    assert.deepEqual(replay.events,[notification])
  } finally { await f.adapter.close() }
})

test('stream notifications wait for the exact reply and clarification reads cannot delay tokens', async () => {
  const syncs = []
  const interactions = {
    bindSession: () => ({}),
    syncSession: (_args, _binding, values, ready) => syncs.push({values,ready}),
    pending: () => [],
  }
  const f = fixture([], undefined, undefined, interactions)
  const pendingReads = []
  const original = f.dsh.call
  f.dsh.call = (namespace, method, args, signal) => {
    if (method !== 'projections') return original(namespace,method,args,signal)
    return new Promise(resolve => pendingReads.push(resolve))
  }
  let replied
  const afterReply = new Promise(resolve => { replied = resolve })
  try {
    await f.adapter.rpc({...f.request,method:'session.resume',params:{session_id:'web-id'},afterReply})
    const {stream} = f.streams[0]
    stream.push(event(5,'turn/start',{turn:2}))
    stream.push(event(6,'tool/ptc-dispatch',{}))
    stream.push({type:'assistant-stream',frame:{type:'start',attemptId:'answer'}})
    stream.push({type:'assistant-stream',frame:{type:'chunk',attemptId:'answer',index:0,chunk:{type:'text-delta',text:'one'}}})
    await delay(10)
    assert.deepEqual(f.emitted,[])
    replied()
    await until(() => pendingReads.length === 1 && f.emitted.some(frame => frame.type === 'message.delta'))
    stream.push(event(7,'agent/inbox/spliced',{inserted:[]}))
    stream.push({type:'assistant-stream',frame:{type:'chunk',attemptId:'answer',index:1,chunk:{type:'text-delta',text:'two'}}})
    await until(() => f.emitted.filter(frame => frame.type === 'message.delta').length === 2)
    assert.equal(pendingReads.length,1)
    pendingReads[0]({asOfSeq:6,values:{questions:'stale'}})
    await until(() => pendingReads.length === 2)
    assert.equal(syncs.some(sync => sync.values.questions === 'stale'),false)
    pendingReads[1]({asOfSeq:8,values:{questions:'fresh'}})
    await delay(10)
    assert.equal(syncs.some(sync => sync.values.questions === 'fresh'),false)
    stream.push(event(8,'todo/write',{todos:[]}))
    await until(() => syncs.some(sync => sync.values.questions === 'fresh'))
    assert.deepEqual(f.emitted.filter(frame => frame.type === 'message.delta').map(frame => frame.payload.text),['one','two'])
  } finally { replied(); for (const resolve of pendingReads) resolve(null); await f.adapter.close() }
})

test('delivers an explicit empty todo baseline for null, empty and missing projections', async () => {
  for (const todos of [null, [], undefined]) {
    const f = fixture([], undefined, todos)
    try {
      const snapshot = await f.rpc('session.resume',{session_id:'web-id'})
      assert.deepEqual(f.emitted,[])
      await until(()=>f.emitted.length>0)
      assert.deepEqual(f.emitted.map(frame=>[frame.type,frame.payload]),[
        ['todo.updated',{todos:[],revision:5}],
      ])
      assert.deepEqual(snapshot.todo_state,{todos:[],revision:5})
    } finally { await f.adapter.close() }
  }
})

test('replaces live todos, clears the next turn, and restores the finished list on reattach', async () => {
  const initial = [{content:'Earlier work',status:'completed'}]
  const first = [{content:'Trace updates',status:'in_progress'}, {content:'Draft notes',status:'pending'}]
  const last = [{content:'Trace updates',status:'completed'}, {content:'Verify replay',status:'pending'}]
  const f = fixture([], undefined, initial)
  try {
    const session = {session_id:'web-id'}
    const snapshot = await f.rpc('session.resume',session)
    const {stream} = f.streams[0]
    const begin = event(5,'turn/start',{turn:2})
    const write = event(6,'todo/write',{todos:first})
    const replace = event(7,'todo/write',{todos:last})
    const end = event(8,'turn/end',{turn:2,reason:{kind:'completed'}})
    for (const frame of [begin,write,replace,write,end]) stream.push(frame)
    await until(()=>f.emitted.some(frame=>frame.type==='message.complete'))

    const updates = f.emitted.filter(frame=>frame.type==='todo.updated')
    assert.deepEqual(updates.map(frame=>frame.payload.revision),[5,6,7,8])
    assert.deepEqual(updates.map(frame=>frame.payload.todos.map(({id,...todo})=>todo)),[initial,[],first,last])
    assert.equal(f.emitted[f.emitted.indexOf(updates[1])-1]?.type,'message.start')
    const firstId = updates[2].payload.todos[0].id
    assert.ok(typeof firstId==='string' && firstId.trim())
    assert.equal(updates[3].payload.todos[0].id,firstId)
    assert.notEqual(updates[3].payload.todos[1].id,firstId)
    const replay = await f.rpc('session.events.since',{...session,last_sequence:updates[0].seq,replay_epoch:snapshot.replay_epoch})
    assert.equal(replay.snapshot_required,false)
    assert.deepEqual(replay.events,f.emitted.slice(1))

    f.advanceOpening([begin,write,replace,end],last)
    const resumed = await f.rpc('session.resume',session)
    assert.notEqual(resumed.replay_epoch,snapshot.replay_epoch)
    assert.equal(resumed.running,false)
    await until(()=>f.emitted.some(frame=>frame.replay_epoch===resumed.replay_epoch))
    const restored = f.emitted.filter(frame=>frame.replay_epoch===resumed.replay_epoch)
    assert.deepEqual(restored.map(frame=>[frame.type,frame.seq]),[['todo.updated',1]])
    assert.deepEqual(restored[0].payload,{todos:updates[3].payload.todos,revision:9})
    assert.deepEqual(resumed.todo_state,restored[0].payload)
  } finally { await f.adapter.close() }
})

test('restores todos after both an opening and a late assistant message.start during an active turn', async () => {
  const todos = [{content:'Check Android rendering',status:'in_progress'}]
  const history = [event(5,'turn/start',{turn:2}),event(6,'todo/write',{todos})]
  const activeAttempt = {attemptId:'opening',startedAfterSeq:6,turn:2,step:1,nextIndex:1,
    stream:[{type:'text-chunks',index:0,time0:1000,dt:[0],texts:['Opening answer']}]}
  for (const attempt of [activeAttempt,undefined]) {
    const f = fixture(history,attempt,todos)
    try {
      const snapshot = await f.rpc('session.resume',{session_id:'web-id'})
      assert.equal(snapshot.running,true)
      assert.deepEqual(f.emitted,[])
      const stream = f.streams[0].stream
      if (!attempt) {
        await until(()=>f.emitted.some(frame=>frame.type==='todo.updated'))
        stream.push({type:'assistant-stream',frame:{type:'start',attemptId:'late',revision:1,turn:2,step:1}})
        stream.push({type:'assistant-stream',frame:{type:'chunk',attemptId:'late',revision:2,index:0,chunk:{type:'text-delta',index:0,text:'Late answer'}}})
      }
      await until(()=>f.emitted.some(frame=>frame.type==='message.delta'))
      const types = f.emitted.map(frame=>frame.type)
      assert.deepEqual(types,attempt ? ['message.start','todo.updated','message.delta'] :
        ['todo.updated','message.start','todo.updated','message.delta'])
      const updates = f.emitted.filter(frame=>frame.type==='todo.updated')
      for (const frame of updates) assert.deepEqual(frame.payload,snapshot.todo_state)
      assert.deepEqual(snapshot.todo_state.todos.map(({id,...todo})=>todo),todos)
      assert.equal(snapshot.todo_state.revision,7)
      const replay = await f.rpc('session.events.since',{
        session_id:'web-id',last_sequence:0,replay_epoch:snapshot.replay_epoch,
      })
      assert.equal(replay.snapshot_required,false)
      assert.deepEqual(replay.events,f.emitted)
    } finally { await f.adapter.close() }
  }
})

test('Hermes permission commands use the native DSH command on the selected session', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  const presets = ['read-only', 'workspace-write', 'danger-full-access']
  let current = 'workspace-write'
  const executed = []
  f.dsh.call = async (namespace,method,args,signal) => {
    if (namespace === 'permissionPresets') {
      assert.equal(method, 'catalog')
      assert.deepEqual(args, {})
      return {options:presets.map(value=>({value,name:value})),defaultOptions:[],defaultPreset:'workspace-write'}
    }
    if (namespace === 'skills') {
      assert.equal(method,'list')
      assert.deepEqual(args,{request:{sessionId:'web-id'}})
      return {skills:[]}
    }
    if (namespace === 'commands') {
      if (method === 'list') {
        assert.deepEqual(args,{agentId:'web-id'})
        return [{name:'permission',description:'View or change permission',input:{hint:'[preset]'}}]
      }
      assert.equal(method,'execute')
      assert.equal(args.agentId,'web-id')
      assert.deepEqual(args.submittedAttachments,[])
      executed.push(args.line)
      const preset=args.line.slice('/permission'.length).trim()
      if (preset) current=preset
      return {commandId:'native-command',result:{kind:'success',text:`preset ${current}`}}
    }
    return originalCall(namespace,method,args,signal)
  }
  try {
    const params = {session_id:'web-id',name:'/permission'}
    const catalog = await f.rpc('commands.catalog',{session_id:'web-id'})
    assert.ok(catalog.categories[0].pairs.some(([name])=>name==='/permission'))
    const read = await f.rpc('command.dispatch',{...params,arg:''})
    assert.equal(read.type,'exec')
    assert.equal(read.output,'preset workspace-write')
    await assert.rejects(f.rpc('command.dispatch',{...params,arg:'danger-full-access'}),{status:403})
    f.request.device.approvals = true
    const suggestions = await f.rpc('complete.slash',{session_id:'web-id',text:'/permission d'})
    assert.ok(suggestions.items.some(item=>item.text.endsWith('danger-full-access')))
    const switched = await f.rpc('command.dispatch',{...params,arg:'danger-full-access'})
    assert.equal(switched.output,'preset danger-full-access')
    const restored = await f.rpc('slash.exec',{session_id:'web-id',command:'/permission read-only'})
    assert.equal(restored.output,'preset read-only')
    await assert.rejects(f.rpc('command.dispatch',{...params,session_id:'internal',arg:'workspace-write'}),{status:404})
    await assert.rejects(f.rpc('command.dispatch',{...params,arg:'arbitrary'}),{status:400})
    assert.deepEqual(executed,['/permission','/permission danger-full-access','/permission read-only'])
    assert.equal(f.calls.some(([method])=>method==='prompt'),false)
  } finally { await f.adapter.close() }
})

test('discovers the selected Agent commands and user-invocable skills, including mobile aliases', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  const commands = [
    {name:'compact',description:'Compact older messages'},
    {name:'goal',description:'Manage a goal',input:{hint:'[objective]'}},
    {name:'help',description:'Custom Host help'},
    {name:'dsh-help',description:'Another Host command'},
    {name:'permission',description:'View or change permission',input:{hint:'[preset]'}},
  ]
  const skills = [{name:'review',description:'Review source',modelInvocable:true},
    {name:'stop',description:'A user-only skill',modelInvocable:false},
    {name:'goal',description:'Shadowed skill',modelInvocable:true}]
  const executions = []
  f.dsh.call = async (namespace,method,args,signal) => {
    if (namespace === 'commands' && method === 'list') {
      assert.deepEqual(args,{agentId:'web-id'})
      return commands
    }
    if (namespace === 'skills') {
      assert.equal(method,'list')
      assert.deepEqual(args,{request:{sessionId:'web-id'}})
      return {skills}
    }
    if (namespace === 'commands' && method === 'execute') {
      assert.equal(args.agentId,'web-id')
      assert.deepEqual(args.submittedAttachments,[])
      executions.push(args.line)
      if (args.line === '/goal invalid') return {result:{kind:'error',text:'Invalid goal'}}
      return {result:{kind:'success',text:'native result',...(args.line === '/compact' ? {sourceEventSeq:10} : {})}}
    }
    return originalCall(namespace,method,args,signal)
  }
  const session = {session_id:'web-id'}
  try {
    const restricted = await f.rpc('commands.catalog',session)
    assert.deepEqual(restricted.pairs.map(([name])=>name), ['/permission','/review','/dsh-stop','/dsh-skill-goal'])
    await assert.rejects(f.rpc('slash.exec',{...session,command:'/goal task'}),{status:403})
    f.request.device.approvals = true
    const catalog = await f.rpc('commands.catalog',session)
    assert.deepEqual(catalog.pairs.map(([name])=>name), ['/compact','/goal','/dsh-dsh-help','/dsh-help','/permission','/model','/review','/dsh-stop','/dsh-skill-goal'])
    assert.match(catalog.pairs.find(([name])=>name==='/goal')[1],/\[objective\]/)
    assert.equal(catalog.commands['/review'].slash_exec,true)
    assert.deepEqual(catalog.categories.map(category=>category.name),['DSH','Skills'])
    assert.ok((await f.rpc('complete.slash',{...session,text:'/he'})).items.some(item=>item.text==='/dsh-dsh-help'))
    const dispatched = await f.rpc('command.dispatch',{...session,name:'/goal',arg:'make progress\nwith details'})
    assert.deepEqual(dispatched,{type:'exec',output:'native result'})
    assert.equal((await f.rpc('slash.exec',{...session,command:'/dsh-dsh-help'})).output,'native result')
    assert.deepEqual(await f.rpc('command.dispatch',{...session,name:'dsh-stop',arg:'details'}),
      {type:'skill',message:'/stop details',display:'/stop details'})
    assert.deepEqual(await f.rpc('slash.exec',{...session,command:'/review module'}),
      {type:'skill',message:'/review module',display:'/review module'})
    assert.deepEqual(await f.rpc('slash.exec',{...session,command:'/dsh-skill-goal objective'}),
      {type:'skill',message:'/goal objective',display:'/goal objective'})
    assert.deepEqual(await f.rpc('session.compress',session),{status:'ok',compressed:true,message:'native result'})
    await assert.rejects(f.rpc('session.compress',{...session,focus_topic:'topic'}),{status:400})
    await assert.rejects(f.rpc('slash.exec',{...session,command:'/goal invalid'}),{message:'Invalid goal'})
    assert.equal(await f.rpc('slash.exec',{...session,command:'/unknown'}),undefined)
    commands.push({name:'plugin-new',description:'New live plugin command'})
    assert.ok((await f.rpc('commands.catalog',session)).pairs.some(([name])=>name==='/plugin-new'))
    assert.deepEqual(executions,['/goal make progress\nwith details','/help','/compact','/goal invalid'])
    assert.equal(f.calls.some(([method])=>method==='prompt'),false)
  } finally { await f.adapter.close() }
})

test('authority session.mutate compress executes the native compact command once and returns a receipt', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  const executed = []
  f.dsh.call = async (namespace, method, args, signal) => {
    if (namespace === 'commands' && method === 'list') return [{name:'compact',description:'Compact older messages'}]
    if (namespace === 'skills' && method === 'list') return {skills:[]}
    if (namespace === 'commands' && method === 'execute') {
      executed.push(args.line)
      assert.equal(args.agentId, 'web-id')
      f.advanceOpening([event(5,'command/run',{}),event(6,'command/done',{})])
      return {result:{kind:'success',text:'Compacted history',sourceEventSeq:5}}
    }
    return originalCall(namespace,method,args,signal)
  }
  const params = {session_id:'web-id', request_id:'mutate-compact-1', expected_revision:5,
    expected_generation:1, operation:'compress', payload:{}}
  try {
    await assert.rejects(f.rpc('session.mutate',params),{status:403})
    f.request.device.approvals = true
    const result = await f.rpc('session.mutate',params)
    assert.equal(result.session_id,'web-id')
    assert.equal(result.target_session_id,'web-id')
    assert.equal(result.request_id,params.request_id)
    assert.equal(result.revision,7)
    assert.equal(result.execution_generation,1)
    assert.equal(result.compressed,true)
    assert.equal(result.message,'Compacted history')
    assert.deepEqual(await f.rpc('session.mutate',params),result)
    await assert.rejects(f.rpc('session.mutate',{...params,expected_generation:2}),{status:409})
    await assert.rejects(f.rpc('session.mutate',{...params,session_id:'internal'}),{status:404})
    await assert.rejects(f.rpc('session.mutate',{...params,request_id:'focused',payload:{focus:'topic'}}),{status:400})
    assert.equal(await f.rpc('session.mutate',{...params,operation:'rewind'}),undefined)
    assert.deepEqual(executed,['/compact'])
  } finally { await f.adapter.close() }
})

test('authority session.mutate branch forks the requested message prefix and returns a child receipt', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  const forks = []
  f.dsh.forkSession = async (sessionId, atSeq) => {
    forks.push([sessionId, atSeq])
    return 'branch-child'
  }
  f.dsh.call = async (namespace, method, args, signal) => {
    if (namespace === 'session' && method === 'rename' && args.request.sessionId === 'branch-child') {
      f.calls.push([method, args])
      return { title: args.request.title, seq: 5 }
    }
    return originalCall(namespace, method, args, signal)
  }
  f.request.device.approvals = true
  const params = { session_id: 'web-id', request_id: 'branch-1', expected_revision: 5,
    expected_generation: 1, operation: 'branch', payload: { title: 'Focused branch', through_message_id: 4 } }
  try {
    const result = await f.rpc('session.mutate', params)
    assert.deepEqual(forks, [['web-id', 3]])
    assert.deepEqual(result, {
      session_id: 'web-id', operation: 'branch', request_id: 'branch-1', revision: 5,
      execution_generation: 1, branched_session_id: 'branch-child',
    })
    assert.deepEqual(await f.rpc('session.mutate', params), result)
    assert.equal(forks.length, 1)
    await assert.rejects(f.rpc('session.mutate', { ...params, payload: { title: 'Other branch', through_message_id: 4 } }), { status: 409 })
    assert.deepEqual(f.calls.filter(([method]) => method === 'rename'), [
      ['rename', { request: { sessionId: 'branch-child', title: 'Focused branch' } }],
    ])
  } finally { await f.adapter.close() }
})

test('Android can resolve an old branch ordinal against the same history order as REST', async () => {
  const history = Array.from({ length: 120 }, (_, index) => assistant(index + 5, `reply ${index}`))
  const f = fixture(history)
  f.request.device.approvals = true
  const forks = []
  f.dsh.forkSession = async (sessionId, atSeq) => {
    forks.push([sessionId, atSeq])
    return 'old-branch'
  }
  try {
    const rest = await f.http('/api/sessions/web-id/messages', { limit: '200', order: 'oldest' })
    const selectedPosition = rest.messages.findIndex(row => row.content === 'Web response')
    assert.equal(selectedPosition, 1)
    const snapshot = await f.rpc('session.resume', { session_id: 'web-id', omit_messages: false, defer_history: false })
    assert.deepEqual(snapshot.messages.map(row => row.row_id), rest.messages.map(row => row.id))
    const selected = snapshot.messages[selectedPosition]
    assert.equal(selected.text, 'Web response')
    await f.rpc('session.mutate', { session_id: 'web-id', request_id: 'long-branch', operation: 'branch',
      expected_revision: snapshot.revision, expected_generation: snapshot.execution_generation,
      payload: { through_message_id: selected.row_id } })
    assert.deepEqual(forks, [['web-id', 3]])
  } finally { await f.adapter.close() }
})

test('branch retry after the child is created does not fork a second child', async () => {
  const f = fixture()
  f.request.device.approvals = true
  const originalCall = f.dsh.call
  let forks = 0
  let failAfterFork = false
  f.dsh.forkSession = async () => {
    forks++
    failAfterFork = true
    return 'branch-child'
  }
  f.dsh.call = async (namespace, method, args, signal) => {
    if (namespace === 'session' && method === 'state' && failAfterFork) {
      failAfterFork = false
      throw Error('post-branch observation unavailable')
    }
    return originalCall(namespace, method, args, signal)
  }
  const params = { session_id: 'web-id', request_id: 'branch-retry', expected_revision: 5,
    expected_generation: 1, operation: 'branch', payload: { through_message_id: 4 } }
  try {
    await assert.rejects(f.rpc('session.mutate', params), /post-branch observation unavailable/)
    const result = await f.rpc('session.mutate', params)
    assert.equal(result.branched_session_id, 'branch-child')
    assert.equal(forks, 1)
  } finally { await f.adapter.close() }
})

test('branch repairs a partial workspace bind before exposing the child to a scoped device', async () => {
  const f = fixture()
  f.request.device.approvals = true
  f.request.device.workspaceIds = ['workspace-a']
  let attached = false
  let forks = 0
  f.workspace.authorizeSession = async id => id === 'web-id' || id === 'branch-child' && attached
  f.dsh.forkSession = async () => {
    forks++
    throw Object.assign(new Error('Binding failed'), { code: 'session/workspace-attach-failed',
      details: { sessionId: 'branch-child', workspaceId: 'workspace-a' } })
  }
  f.dsh.ensureWorkspaceMembership = async request => {
    assert.deepEqual(request, { workspaceId: 'workspace-a', sessionId: 'branch-child', sourceSessionId: 'web-id' })
    attached = true
  }
  const params = { session_id: 'web-id', request_id: 'branch-scoped', expected_revision: 5,
    expected_generation: 1, operation: 'branch', payload: {} }
  try {
    assert.equal((await f.rpc('session.mutate', params)).branched_session_id, 'branch-child')
    assert.equal(forks, 1)
    attached = false
    await assert.rejects(f.rpc('session.mutate', params), { status: 404 })
    assert.equal(forks, 1)
  } finally { await f.adapter.close() }
})

test('branch rejects an active source and never silently widens an explicit boundary', async () => {
  const f = fixture()
  f.request.device.approvals = true
  f.dsh.forkSession = async () => { assert.fail('Branch must reject before forking') }
  const params = { session_id: 'web-id', request_id: 'branch-busy', expected_revision: 5,
    expected_generation: 1, operation: 'branch', payload: { through_message_id: 5 } }
  try {
    f.advanceOpening([event(5, 'turn/start', { turn: 2 })])
    await assert.rejects(f.rpc('session.mutate', params), { status: 409, message: /Stop the current turn/ })
    f.advanceOpening([event(6, 'turn/end', { turn: 2, reason: { kind: 'completed' } })])
    await assert.rejects(f.rpc('session.mutate', { ...params, request_id: 'branch-invalid', payload: { through_message_id: 99 } }), { status: 409 })
    await assert.rejects(f.rpc('session.mutate', { ...params, request_id: 'branch-context', payload: { through_message_id: 3 } }), { status: 409 })
    await assert.rejects(f.rpc('session.mutate', { ...params, request_id: 'branch-stale', payload: {} }), { status: 409, rpcReason: 'revision_conflict' })
  } finally { await f.adapter.close() }
})

test('compact retry after the post-command state read fails does not execute it again', async () => {
  const f = fixture()
  f.request.device.approvals = true
  const original = f.dsh.call
  let executions = 0
  let failRead = true
  f.dsh.call = async (namespace, method, args, signal) => {
    if (namespace === 'commands' && method === 'list') return [{name:'compact',description:'Compact history'}]
    if (namespace === 'skills' && method === 'list') return {skills:[]}
    if (namespace === 'commands' && method === 'execute') {
      executions++
      f.advanceOpening([event(5,'command/run',{}),event(6,'command/done',{})])
      return {result:{kind:'success',text:'Compacted history',sourceEventSeq:5}}
    }
    if (method === 'state' && executions && failRead) {
      failRead = false
      throw Error('post-command observation unavailable')
    }
    return original(namespace,method,args,signal)
  }
  const params = {session_id:'web-id',request_id:'compact-retry',expected_revision:5,
    expected_generation:1,operation:'compress',payload:{}}
  try {
    await assert.rejects(f.rpc('session.mutate',params),/post-command observation unavailable/)
    const receipt = await f.rpc('session.mutate',params)
    assert.equal(receipt.revision,7)
    assert.equal(receipt.compressed,true)
    assert.deepEqual(await f.rpc('session.mutate',params),receipt)
    assert.equal(executions,1)
  } finally { await f.adapter.close() }
})

test('slash catalog stays populated before a runtime ID and for a prepared blank session', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  f.request.device.approvals = true
  const blank = {sessionId:'blank-id',cwd:'/projects/a',blank:true,agentAvailable:false}
  const observations = []
  f.dsh.call = async (namespace,method,args,signal) => {
    if (namespace === 'session' && method === 'list') {
      const result = await originalCall(namespace,method,args,signal)
      return {items:[blank,...result.items]}
    }
    if (namespace === 'commands' || namespace === 'skills') throw Error('prepared Session has no active Agent')
    return originalCall(namespace,method,args,signal)
  }
  f.dsh.activateSession = async () => { throw Error('Discovery must not activate an Agent') }
  f.dsh.discoverCatalog = async (session,signal) => {
    observations.push(session?.sessionId)
    return {commands:[{name:'permission',description:'View or change permission'},{name:'goal',description:'Manage a goal'}],
      skills:[{name:'review',description:'Review source'}]}
  }
  try {
    for (const params of [{}, {session_id:''}, {session_id:'blank-id'}]) {
      const catalog = await f.rpc('commands.catalog',params)
      assert.ok(catalog.pairs.some(([name])=>name==='/permission'))
      assert.ok(catalog.pairs.some(([name])=>name==='/goal'))
      assert.ok(catalog.pairs.some(([name])=>name==='/review'))
      assert.ok(catalog.categories[0].pairs.some(([name])=>name==='/permission'))
    }
    assert.deepEqual((await f.rpc('complete.slash',{session_id:'',text:'/per'})).items.map(row=>row.text),['/permission'])
    assert.deepEqual(observations,[undefined,undefined,'blank-id',undefined])
    await assert.rejects(f.rpc('command.dispatch',{name:'permission',arg:'danger-full-access'}),{status:400})
    const unavailableSkills = f.dsh.call
    f.dsh.call = async (namespace,method,args,signal) => {
      if (namespace === 'commands' && method === 'list') return [{name:'permission',description:'Permission'}]
      if (namespace === 'commands' && method === 'execute') return {result:{kind:'success',text:'current preset'}}
      return unavailableSkills(namespace,method,args,signal)
    }
    assert.deepEqual(await f.rpc('command.dispatch',{session_id:'blank-id',name:'permission'}),{type:'exec',output:'current preset'})
  } finally { await f.adapter.close() }
})

test('mobile model command selects the actual DSH model route and reasoning effort', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  let selected = {provider:'provider',model:'model-a'}
  f.request.device.approvals = true
  f.dsh.call = async (namespace,method,args,signal) => {
    if (namespace === 'commands' && method === 'list') return []
    if (namespace === 'skills' && method === 'list') return {skills:[]}
    if (namespace === 'session' && method === 'modelCatalog') return {default:{provider:'provider',model:'model-a'},groups:[{id:'provider',name:'Provider',models:[
      {id:'model-a',name:'Model A'}, {id:'model-b',name:'Model B',reasoning:{efforts:[{id:'high',name:'High'}]}},
    ]}]}
    if (namespace === 'session' && method === 'projections') return {values:{modelSelection:{next:selected}}}
    if (namespace === 'session' && method === 'selectModel') assert.fail('Remote model selection saves the global default')
    return originalCall(namespace,method,args,signal)
  }
  f.dsh.selectSessionModel = async (sessionId, selection, signal) => {
    assert.equal(sessionId, 'web-id')
    assert.equal(signal, f.controller.signal)
    selected = selection
    return selected
  }
  const session = {session_id:'web-id'}
  try {
    assert.match((await f.rpc('slash.exec',{...session,command:'/model'})).output,/Current model: provider\/model-a/)
    assert.deepEqual((await f.rpc('complete.slash',{...session,text:'/model provider/model-b h'})).items.map(item=>item.text),['/model provider/model-b high'])
    await assert.rejects(f.rpc('slash.exec',{...session,command:'/model provider/model-b unknown'}),{status:400})
    assert.equal((await f.rpc('command.dispatch',{...session,name:'/model',arg:'provider/model-b high'})).output,'Selected provider/model-b (high)')
    assert.deepEqual(selected,{provider:'provider',model:'model-b',reasoningEffort:'high'})
  } finally { await f.adapter.close() }
})

test('reads Execution panel data through the authorized ordinary DSH session', async () => {
  const f = fixture()
  const originalCall = f.dsh.call
  const processes = [{session_id:'bash-one',command:'npm test',status:'running'},
    {session_id:'bash-two',command:'node --test',status:'completed',exit_code:0,output_tail:'passed'}]
  f.dsh.listProcesses = async (sessionId, signal) => {
    assert.equal(sessionId,'web-id')
    assert.equal(signal,f.controller.signal)
    return [{jobId:'bash-one',label:'npm test',status:'running'},
      {jobId:'bash-two',label:'node --test',status:'completed',exitCode:0,outputTail:'passed'}]
  }
  f.dsh.call = async (namespace,method,args,signal) => {
    if (namespace === 'session' && method === 'projections') {
      assert.deepEqual(args,{request:{sessionId:'web-id'}})
      return {kind:'sequenced',asOfSeq:4,values:{
        tokenUsage:{uncachedInputTokens:30,cacheReadTokens:100,cacheWriteTokens:5,outputTokens:15},
        contextPressure:{pressureTokens:130,projectedTokens:140,contextWindow:200},
        modelSelection:{next:{provider:'provider',model:'model-a'}},
      }}
    }
    return originalCall(namespace,method,args,signal)
  }
  const session = {session_id:'web-id'}
  try {
    assert.deepEqual(await f.rpc('process.list',session),{processes})
    assert.deepEqual(await f.rpc('session.usage',session),{model:'model-a',input:135,output:15,total:150,
      cache_read:100,cache_write:5,context_used:140,context_max:200,context_percent:70,context_estimated:true,credits_lines:[]})
    // The authority-mode APK converts its legacy session.usage call to this wire method.
    assert.deepEqual(await f.rpc('session.stats',session),{model:'model-a',input_tokens:135,output_tokens:15,
      prompt_tokens:135,completion_tokens:15,total_tokens:150,cache_read_tokens:100,cache_write_tokens:5,
      context_tokens:140,context_length:200,context_estimated:true,credits_lines:[]})
    assert.deepEqual(await f.rpc('rollback.list',session),{enabled:false,checkpoints:[]})
    assert.deepEqual(await f.rpc('delegation.status',{}),{active:[],paused:[],max_spawn_depth:0,max_concurrent_children:0})
    const control = await f.rpc('session.control.read',session)
    assert.deepEqual(control.control,{goal:null,loop:null,heartbeat:null,revision:'0',updated_at:1.2})
    for (const method of ['process.list','session.usage','session.stats','rollback.list','session.control.read']) {
      await assert.rejects(f.rpc(method,{session_id:'internal'}),{status:404})
    }
  } finally { await f.adapter.close() }
})

test('recovers a reserved Session after a partial workspace binding failure without creating twice', async () => {
  const f = fixture()
  f.request.device.workspaceIds = ['workspace-a']
  const members = new Set(['web-id'])
  f.workspace.authorizeSession = async (id, args) => {
    assert.equal(args.device,f.request.device)
    return members.has(id)
  }
  f.workspace.canDeliverSession = id => members.has(id)
  f.workspace.filterSessions = async items => items.filter(item => members.has(item.sessionId))
  const resolve = f.workspace.resolveCwd
  f.workspace.resolveCwd = async (path,args,options) => {
    assert.equal(args.device,f.request.device)
    assert.deepEqual(options,{forCreation:true})
    return resolve(path)
  }
  const original = f.dsh.call
  let reserved
  let attempts = 0
  f.dsh.call = async (namespace,method,args,signal) => {
    if (method !== 'create') return original(namespace,method,args,signal)
    const created = await original(namespace,method,args,signal)
    reserved = created.sessionId
    throw Object.assign(Error('workspace bind failed'),{code:'session/workspace-attach-failed'})
  }
  f.dsh.ensureWorkspaceMembership = async (request,signal) => {
    assert.deepEqual(request,{workspaceId:'workspace-a',sessionId:reserved,cwd:'/projects/a'})
    assert.equal(signal,f.controller.signal)
    attempts++
    if (attempts === 1) throw Error('membership repair temporarily failed')
    members.add(reserved)
  }
  const params = {cwd:'/projects/a',request_id:'partial-bind',source:'gui',title:'Recovered'}
  try {
    await assert.rejects(f.rpc('session.create',params),/membership repair temporarily failed/)
    assert.equal((await f.http('/api/sessions')).sessions.some(row => row.id === reserved),false)
    const recovered = await f.rpc('session.create',params)
    assert.equal(recovered.session_id,reserved)
    assert.equal((await f.rpc('session.create',params)).session_id,reserved)
    assert.equal(f.calls.filter(([method]) => method === 'create').length,1)
    assert.equal(attempts,2)
  } finally { await f.adapter.close() }
})

test('scoped sessions authorize exact reads, attach, prompts and event delivery by current membership', async () => {
  const f = fixture()
  f.request.device.workspaceIds = ['workspace-a']
  const members = new Set(['web-id'])
  const original = f.dsh.call
  f.dsh.lookupSession = async (id,signal) => {
    assert.equal(signal,f.controller.signal)
    if (id === 'web-id') return {sessionId:id,cwd:'/projects/a'}
    return undefined
  }
  f.workspace.authorizeSession = async (id,args) => { assert.equal(args.profile,'office'); return members.has(id) }
  f.workspace.filterSessions = async (items,args) => { assert.equal(args.device,f.request.device); return items.filter(item => members.has(item.sessionId)) }
  f.workspace.canDeliverSession = id => members.has(id)
  try {
    assert.deepEqual((await f.http('/api/sessions')).sessions.map(row => row.id),['web-id'])
    assert.equal(await f.adapter.canonicalSession(f.request),undefined)
    await assert.rejects(f.rpc('session.create',{title:'Bot Chat',hidden:true,follow_profile_config:true,source:'gui'}),{status:404})
    await assert.rejects(f.http('/api/sessions/internal/messages'),{status:404})
    const count = f.calls.length
    const snap = await f.rpc('session.resume',{session_id:'web-id'})
    assert.deepEqual(f.calls.slice(count).map(([method]) => method),['state'])
    const before = f.calls.length
    await f.rpc('prompt.submit',{session_id:'web-id',text:'authorized',submission_id:'scope-one'})
    assert.deepEqual(f.calls.slice(before).map(([method]) => method),['prompt'])
    await until(() => f.emitted.some(frame => frame.type === 'todo.updated'))
    members.clear()
    const emitted = f.emitted.length
    f.streams[0].stream.push(event(5,'turn/start',{turn:2}))
    await until(() => f.streams[0].signal.aborted)
    assert.equal(f.emitted.length,emitted)
    await assert.rejects(f.rpc('session.events.since',{session_id:'web-id',replay_epoch:snap.replay_epoch,last_sequence:0}),{status:404})
    await assert.rejects(f.rpc('prompt.submit',{session_id:'web-id',text:'revoked',submission_id:'scope-two'}),{status:404})
    assert.equal(f.accepted.size,1)
  } finally { f.dsh.call = original; await f.adapter.close() }
})

test('creates once with stable DSH identity, takes existing workspace and rejects destructive verbs', async () => {
  const f = fixture()
  try {
    const params = {cwd:'/projects/a',request_id:'new-one',source:'gui'}
    const first = await f.rpc('session.create', params)
    const second = await f.rpc('session.create',params)
    assert.equal(first.session_id, second.session_id)
    assert.equal(f.calls.filter(([method])=>method==='create').length,1)
    const recovered = createConversations({dsh:f.dsh,workspace:f.workspace})
    try {
      const result = await recovered.rpc({...f.request,method:'session.create',params})
      assert.equal(result.session_id,first.session_id)
      assert.equal(f.calls.filter(([method])=>method==='create').length,1)
    } finally { await recovered.close() }
    await assert.rejects(f.rpc('session.create',{...params,parent_session_id:'web-id'}),{status:400})
    assert.equal((await f.rpc('session.cwd.set',{session_id:'web-id',cwd:'/projects/a'})).cwd,'/projects/a')
    assert.deepEqual(await f.rpc('session.interrupt',{session_id:'web-id'}),{status:'interrupted',interrupted:true})
  } finally { await f.adapter.close() }
})
