import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createApprovals } from '../src/approvals.mjs'

function channel(signal) {
  const queue=[]
  let wake
  signal.addEventListener('abort',()=>wake?.(),{once:true})
  return {
    push(value) { queue.push(value); wake?.() },
    async *[Symbol.asyncIterator]() {
      while(!signal.aborted) {
        if(queue.length) yield queue.shift()
        else await new Promise(resolve=>{wake=resolve})
      }
    },
  }
}

async function until(predicate) {
  for (let i=0;i<50;i++) {
    if(predicate()) return
    await delay(2)
  }
  assert.fail('Expected asynchronous interaction did not arrive')
}

function fixture(canDeliverSession) {
  const peers=[]
  const emitted=[]
  const controller=new AbortController()
  const connection={id:'phone-1',signal:controller.signal,emit:event=>emitted.push(event)}
  const device={id:'device1',approvals:true}
  const calls = []
  const dsh={ async call(namespace, method, args) { calls.push({ namespace, method, args }); return true }, async openInteractions(signal) {
    const events=channel(signal)
    const id=`peer-${peers.length+1}`
    const answers=[]
    const peer={id,events,answers,signal,async answer(body) {answers.push(body)}}
    peers.push(peer)
    events.push({type:'ready',clientId:id,host:{home:'/host'}})
    return peer
  } }
  const approvals=createApprovals({dsh,canDeliverSession})
  const args={profile:'office',device,connection,signal:controller.signal}
  return {approvals,peers,emitted,controller,args,calls,
    rpc:(method,params)=>approvals.rpc({...args,method,params})}
}
function waterfall(eventId='event-1',agentId='session-from-web') {
  return {type:'waterfall',event:'approval/request',eventId,agentId,
    request:{toolName:'bash',reason:'Write to authorized test file'}}
}

test('mobile decisions are bound to the exact DSH Peer delivery and first accepted choice', async()=>{
  const f=fixture()
  try {
    f.approvals.attach(f.args.connection,f.args.device,'office')
    f.approvals.attach(f.args.connection,f.args.device,'office')
    await until(()=>f.peers.length===1)
    f.peers[0].events.push(waterfall())
    await until(()=>f.emitted.length===1)
    const event=f.emitted[0]
    assert.equal(event.type,'approval.request')
    assert.equal(event.session_id,'session-from-web')
    const promptId=event.payload.prompt_id
    const params={session_id:event.session_id,prompt_id:promptId,execution_generation:event.execution_generation,choice:'once'}
    assert.deepEqual(event.payload.choices,['once','deny'])
    assert.notEqual(promptId,'event-1')
    assert.equal(f.approvals.pending({...f.args,sessionId:event.session_id})[0].prompt_id,promptId)
    await assert.rejects(f.rpc('approval.respond',{...params,choice:'always'}),{status:400})
    await assert.rejects(f.rpc('approval.respond',{...params,session_id:'different'}),{status:409})
    await assert.rejects(f.rpc('approval.respond',{...params,execution_generation:999}),{status:409})
    const controller=new AbortController()
    const other={id:'phone-2',signal:controller.signal,emit:()=>{}}
    f.approvals.attach(other,{id:'other',approvals:true},'office')
    await until(()=>f.peers.length===2)
    await assert.rejects(f.approvals.rpc({...f.args,connection:other,device:{id:'other',approvals:true},method:'approval.respond',params}),{status:409})
    const result=await f.rpc('approval.respond',params)
    assert.equal(result.resolved,1)
    assert.deepEqual(f.peers[0].answers,[{clientId:'peer-1',eventId:'event-1',outcome:{kind:'result',value:'allowed-once'}}])
    assert.deepEqual(f.peers[1].answers,[])
    assert.equal(f.emitted.at(-1).type,'approval.settled')
    await assert.rejects(f.rpc('approval.respond',params),{status:409})
  } finally { await f.approvals.close() }
})

test('withdrawal and reconnect retire old prompt identities, and nonapproval waterfalls delegate',async()=>{
  const f=fixture()
  try {
    f.approvals.attach(f.args.connection,f.args.device,'office')
    await until(()=>f.peers.length===1)
    f.peers[0].events.push({...waterfall('other'),event:'user-questions/request'})
    await until(()=>f.peers[0].answers.length===1)
    assert.deepEqual(f.peers[0].answers[0],{clientId:'peer-1',eventId:'other',outcome:{kind:'next'}})
    f.peers[0].events.push(waterfall())
    await until(()=>f.emitted.some(event=>event.type==='approval.request'))
    const old=f.emitted.at(-1).payload.prompt_id
    f.peers[0].events.push({type:'cancel',eventId:'event-1'})
    await until(()=>f.emitted.at(-1).type==='approval.settled')
    await assert.rejects(f.rpc('approval.respond',{session_id:'session-from-web',prompt_id:old,execution_generation:1,choice:'deny'}),{status:409})
    f.controller.abort()
    await until(()=>f.peers[0].signal.aborted)
    const ctrl=new AbortController()
    const connection={id:'reconnected',signal:ctrl.signal,emit:event=>f.emitted.push(event)}
    f.approvals.attach(connection,f.args.device,'office')
    await until(()=>f.peers.length===2)
    f.peers[1].events.push(waterfall())
    await until(()=>f.emitted.at(-1).type==='approval.request')
    const fresh=f.emitted.at(-1).payload.prompt_id
    assert.notEqual(fresh,old)
    const result=await f.approvals.rpc({...f.args,connection,signal:ctrl.signal,method:'approval.respond',params:{session_id:'session-from-web',prompt_id:fresh,execution_generation:1,choice:'deny'}})
    assert.equal(result.resolved,1)
    assert.deepEqual(f.peers[1].answers,[{clientId:'peer-2',eventId:'event-1',outcome:{kind:'result',value:'rejected'}}])
  } finally { await f.approvals.close() }
})

test('nonanswering devices cannot open interactions or submit approvals',async()=>{
  const f=fixture()
  try {
    const device={id:'device1',approvals:false}
    f.approvals.attach(f.args.connection,device,'office')
    assert.equal(f.peers.length,0)
    await assert.rejects(f.approvals.rpc({...f.args,device,method:'approval.respond',params:{session_id:'x',choice:'once',prompt_id:'y'}}),{status:403})
    await assert.rejects(f.approvals.rpc({...f.args,device,method:'clarify.respond',params:{}}),{status:403})
  } finally { await f.approvals.close() }
})

test('workspace-scoped interactions delegate foreign deliveries and recheck a presented approval', async () => {
  let approvedSession = 'owned-session'
  const f = fixture((sessionId, { device }) => device.workspaceIds.includes('workspace-a') && sessionId === approvedSession)
  f.args.device.workspaceIds = ['workspace-a']
  try {
    f.approvals.attach(f.args.connection, f.args.device, 'office')
    await until(() => f.peers.length === 1)
    const peer = f.peers[0]
    peer.events.push(waterfall('foreign', 'outside-session'))
    peer.events.push(waterfall('owned', approvedSession))
    await until(() => f.emitted.length === 1)
    assert.deepEqual(peer.answers, [{ clientId: 'peer-1', eventId: 'foreign', outcome: { kind: 'next' } }])
    const promptId = f.emitted[0].payload.prompt_id
    approvedSession = undefined
    assert.deepEqual(await f.rpc('approval.pending', { session_id: 'owned-session' }), { approvals: [] })
    await assert.rejects(f.rpc('approval.respond', {
      session_id: 'owned-session', prompt_id: promptId, choice: 'once', execution_generation: 1,
    }), { status: 409 })
    assert.equal(peer.answers.length, 1)
  } finally { await f.approvals.close() }
})

const questions = [
  { id: 'plan-review', header: 'Plan review', question: 'Proceed?', detail: '## Complete plan\nReview all steps.',
    options: [{ label: 'Approve', description: 'Proceed with the plan' }, { label: 'Keep planning' }],
    intent: { kind: 'plan-review', approve: 'Approve' } },
  { id: 'scope', question: 'Choose scope', multiSelect: true, options: [{ label: 'API' }, { label: 'UI' }] },
  { id: 'feedback', question: 'Add feedback' },
  { id: 'extra', question: 'Any extras?' },
]

async function bindQuestion(f, projection) {
  const scope = {...f.args, sessionId:'session-from-web'}
  const session = new AbortController()
  f.approvals.attach(scope.connection, scope.device, scope.profile)
  await until(() => f.peers.length === 1)
  const binding = f.approvals.bindSession(scope, session.signal)
  f.approvals.syncSession(scope, binding, projection, true)
  return { scope, session, binding }
}

test('authority locks validate each question and submit a structured clarification with original labels', async () => {
  const f = fixture()
  try {
    const { scope } = await bindQuestion(f)
    const peer = f.peers[0]
    const delivery = {...waterfall(), event:'user-questions/request', request:{ questions }}
    peer.events.push(delivery)
    await until(() => f.emitted.length === 1)
    const [{payload, type}] = f.emitted
    assert.equal(type, 'clarify.request')
    assert.match(payload.question, /## Complete plan\nReview all steps\./)
    const id = payload.prompt_id
    assert.deepEqual(await f.rpc('approval.pending', { session_id: scope.sessionId }), { approvals: [] })
    await assert.rejects(f.rpc('approval.respond', { session_id:scope.sessionId, request_id:id, choice:'once' }), { status:409 })
    const lock = (promptId, answer, questionId = promptId) => f.rpc('clarify.lock', { request_id:promptId, question_id:questionId, answer })
    const single = payload.choices[0]
    await assert.rejects(lock(id, single, 'plan-review'), { status:400 })
    assert.deepEqual(await lock(id, single), { status:'ok', remaining:[] })
    assert.deepEqual(await lock(id, single), { status:'ok', remaining:[] })
    await assert.rejects(lock(id, 'Keep planning'), { status:409 })
    const parameters = (prompt_id, answer) => ({ session_id:scope.sessionId, prompt_id, execution_generation:1, answer })
    const params = parameters(id, single)
    await assert.rejects(f.rpc('clarify.respond', {...params, session_id:'foreign'}), { status:409 })
    await assert.rejects(f.rpc('clarify.respond', {...params, execution_generation:2}), { status:409 })
    assert.deepEqual(await f.rpc('clarify.respond', params), { status:'ok', resolved:1 })
    for (const [index, answer] of ['["API","UI"]','Retain the endpoint','Skip this question'].entries()) {
      await until(() => f.emitted.length === 3 + index * 2)
      assert.equal(peer.answers.length, 0)
      const event = f.emitted.at(-1)
      assert.equal(event.type, 'clarify.request')
      assert.notEqual(event.payload.prompt_id, id)
      assert.match(event.payload.question, new RegExp(`Question ${index + 2} of 4`))
      if (index === 0) await assert.rejects(lock(event.payload.prompt_id, '["invalid"]'), {status:400})
      await lock(event.payload.prompt_id, answer)
      assert.deepEqual(await f.rpc('clarify.respond', parameters(event.payload.prompt_id, answer)), {status:'ok',resolved:1})
    }
    assert.deepEqual(peer.answers, [{clientId:'peer-1', eventId:'event-1', outcome:{ kind:'result', value:{ answers:[
      {id:'plan-review', selected:['Approve']}, {id:'scope', selected:['API','UI']},
      {id:'feedback', selected:[], custom:'Retain the endpoint'}, {id:'extra', selected:[]},
    ] } } }])
    await until(() => f.emitted.at(-1).type === 'clarify.settled')
    await assert.rejects(f.rpc('clarify.respond', params), { status:409 })
  } finally { await f.approvals.close() }
})

test('a blocking question received before the session opens is recoverable when the phone attaches', async () => {
  const f = fixture()
  try {
    f.approvals.attach(f.args.connection, f.args.device, 'office')
    await until(() => f.peers.length === 1)
    const peer = f.peers[0]
    peer.events.push({ ...waterfall(), event: 'user-questions/request', request: { questions: [questions[0]] } })
    await delay(10)
    assert.equal(peer.answers.length, 0)
    assert.equal(f.emitted.length, 0)
    const scope = { ...f.args, sessionId: 'session-from-web' }
    const first = new AbortController()
    const binding = f.approvals.bindSession(scope, first.signal)
    f.approvals.syncSession(scope, binding, undefined, true)
    await until(() => f.emitted.length === 1)
    const prompt = f.emitted[0].payload.prompt_id
    first.abort()
    await until(() => f.emitted.at(-1).type === 'clarify.settled')
    assert.equal(peer.answers.length, 0)
    const second = new AbortController()
    const next = f.approvals.bindSession(scope, second.signal)
    f.approvals.syncSession(scope, next, undefined, true)
    await until(() => f.emitted.at(-1).type === 'clarify.request')
    const fresh = f.emitted.at(-1).payload
    assert.notEqual(fresh.prompt_id, prompt)
    await assert.rejects(f.rpc('clarify.respond', { session_id:scope.sessionId, prompt_id:prompt, answer:'old' }), { status:409 })
    assert.deepEqual(await f.rpc('clarify.respond', { session_id:scope.sessionId, prompt_id:fresh.prompt_id, answer:fresh.choices[0] }), { status:'ok', resolved:1 })
    assert.deepEqual(peer.answers, [{ clientId:'peer-1', eventId:'event-1', outcome:{kind:'result',value:{answers:[{id:'plan-review',selected:['Approve']}]}} }])
  } finally { await f.approvals.close() }
})

test('foreground clarification delegates approval intent and withdraws cards on cancellation or detachment', async () => {
  const f = fixture()
  try {
    const {session} = await bindQuestion(f)
    const peer = f.peers[0]
    const question = {...waterfall(), event:'user-questions/request', request:{questions}}
    peer.events.push({...question, eventId:'other-session', agentId:'different'})
    peer.events.push({...question, eventId:'approval-intent', request:{questions:[{...questions[0], intent:{kind:'approval'}}]}})
    await until(() => peer.answers.length === 1)
    assert.deepEqual(peer.answers[0], { clientId:'peer-1', eventId:'approval-intent', outcome:{kind:'next'} })
    assert.equal(f.emitted.length, 0)
    peer.events.push(question)
    await until(() => f.emitted.length === 1)
    peer.events.push({type:'cancel', eventId:'event-1'})
    await until(() => f.emitted.at(-1).type === 'clarify.settled')
    peer.events.push({...question, eventId:'event-2'})
    await until(() => f.emitted.length === 3)
    session.abort()
    await until(() => f.emitted.at(-1).type === 'clarify.settled')
    assert.equal(peer.answers.length, 1)
    peer.events.push({type:'cancel', eventId:'event-2'})
    peer.events.push({type:'cancel', eventId:'other-session'})
    await delay(10)
    assert.equal(f.emitted.filter(event=>event.type==='clarify.request').length, 2)
  } finally { await f.approvals.close() }
})

test('continued projection follows queued Web replies and submits only through userQuestions.answer', async () => {
  const f = fixture()
  try {
    const projection = { userQuestions:{active:[{callId:'call-1', state:'continued', questions:[questions[2]]}]} }
    const { scope, binding } = await bindQuestion(f, projection)
    const original = f.emitted.at(-1).payload.prompt_id
    f.approvals.syncSession(scope, binding, {...projection, inbox:{'next-turn':[{source:{kind:'user-question-reply',callId:'call-1'}}]}})
    assert.equal(f.emitted.at(-1).type, 'clarify.settled')
    assert.deepEqual(await f.rpc('request.answer', {id:original,result:{answer:'old'}}), {status:'expired'})
    f.approvals.syncSession(scope, binding, projection)
    const current = f.emitted.at(-1).payload.prompt_id
    assert.notEqual(current, original)
    assert.deepEqual(await f.rpc('request.answer', {id:current,result:{answer:'Custom answer'}}), {status:'ok',resolved:1})
    assert.deepEqual(f.calls, [{namespace:'userQuestions',method:'answer',args:{agentId:scope.sessionId,callId:'call-1',
      answer:{answers:[{id:'feedback',selected:[],custom:'Custom answer'}]}}}])
    await until(() => f.emitted.at(-1).type === 'clarify.settled')
    f.approvals.syncSession(scope, binding, projection)
    assert.equal(f.emitted.at(-1).type, 'clarify.settled')
  } finally { await f.approvals.close() }
})
