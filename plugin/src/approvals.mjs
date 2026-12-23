import { randomUUID } from 'node:crypto'
import { setImmediate as afterReply, setTimeout as delay } from 'node:timers/promises'
import { clarificationQuestions, continuedQuestions, parseClarificationAnswer } from './clarification.mjs'

const CLARIFICATION_RPC = new Set(['clarify.lock', 'clarify.respond', 'request.answer'])

const EXECUTION_GENERATION = 1
const CHOICES = Object.freeze(['once', 'deny'])

function failure(message, status, rpcCode = -32602) {
  return Object.assign(new Error(message), { status, rpcCode })
}

function keyFor(connection, profile) {
  return JSON.stringify([connection.id, profile])
}

function payloadFor(frame, profile) {
  const request = frame.request
  const description = typeof request?.displayReason?.en === 'string'
    ? request.displayReason.en : request?.reason
  if (typeof frame.agentId !== 'string' || typeof request?.toolName !== 'string' || !request.toolName) return undefined
  return {
    kind: 'approval',
    prompt_id: randomUUID(),
    execution_generation: EXECUTION_GENERATION,
    choices: [...CHOICES],
    command: request.toolName,
    description: typeof description === 'string' ? description : request.toolName,
    tool_name: request.toolName,
    profile,
  }
}

/** One real DSH response Peer per answering mobile connection and profile. */
export function createApprovals({ dsh, logger, canDeliverSession }) {
  const attachments = new Map()
  let closed = false

  function allowsSession(state, sessionId) {
    return state.device.workspaceIds === undefined
      || canDeliverSession?.(sessionId, { device: state.device, profile: state.profile }) === true
  }

  function emit(state, type, entry) {
    if (state.connection.signal.aborted || !allowsSession(state, entry.sessionId)) return
    try {
      state.connection.emit({ type, session_id: entry.sessionId, execution_generation: EXECUTION_GENERATION,
        payload: { ...entry.payload } })
    } catch {
      // The socket may have closed between the signal check and the send.
      state.controller.abort()
    }
  }

  function thenAfterReply(barrier, action) {
    if (!barrier) action()
    else void (barrier === true ? afterReply() : barrier).then(action)
  }

  function offer(state, entry, afterResponse = false) {
    state.pending.set(entry.payload.prompt_id, entry)
    if (entry.eventId) state.byEvent.set(entry.eventId, entry)
    const showIfReady = () => {
      if (state.pending.get(entry.payload.prompt_id) !== entry) return
      if (!entry.questions || state.sessions.get(entry.sessionId)?.ready) show(state, entry)
    }
    thenAfterReply(afterResponse, showIfReady)
  }

  function show(state, entry) {
    if (entry.shown) return
    entry.shown = true
    emit(state, `${entry.payload.kind}.request`, entry)
  }

  function retire(state, entry, afterResponse = false) {
    if (state.pending.get(entry.payload.prompt_id) !== entry) return false
    state.pending.delete(entry.payload.prompt_id)
    if (entry.eventId) state.byEvent.delete(entry.eventId)
    if (entry.shown || entry.inSnapshot) {
      const settle = () => emit(state, `${entry.payload.kind}.settled`, entry)
      // The APK cancels the submission coroutine on the settled notification.
      thenAfterReply(afterResponse || !entry.shown, settle)
    }
    return true
  }

  function clarificationEntry(state, sessionId, questions, delivery, answers = []) {
    const current = [...questions.values()][answers.length]
    const { question, choices, multi_select } = current.wire
    return { ...delivery, sessionId, questions, current, answers, answering: false,
      payload: { kind: 'clarify', prompt_id: randomUUID(), session_id: sessionId,
        execution_generation: EXECUTION_GENERATION, profile: state.profile,
        question: questions.size === 1 ? question : `Question ${answers.length + 1} of ${questions.size}\n\n${question}`,
        choices, multi_select } }
  }

  async function receive(state) {
    while (!state.controller.signal.aborted) {
      const controller = new AbortController()
      const signal = AbortSignal.any([state.controller.signal, controller.signal])
      try {
        const peer = await dsh.openInteractions(signal)
        let clientId
        for await (const frame of peer.events) {
          if (signal.aborted) break
          if (frame.type === 'ready') {
            if (clientId !== undefined || typeof frame.clientId !== 'string' || !frame.clientId) throw new Error('Invalid interaction readiness')
            clientId = frame.clientId
            continue
          }
          if (!clientId) throw new Error('Interaction event before readiness')
          if (frame.type === 'cancel') {
            const entry = state.byEvent.get(frame.eventId)
            if (entry && !(entry.questions && entry.answering)) retire(state, entry)
            continue
          }
          if (frame.type !== 'waterfall') continue
          if (typeof frame.eventId !== 'string' || !frame.eventId) throw new Error('Invalid interaction event identity')
          if (state.byEvent.has(frame.eventId)) continue
          const delivery = { eventId: frame.eventId, clientId, peer, signal }
          if (typeof frame.agentId !== 'string' || !frame.agentId || !allowsSession(state, frame.agentId)) {
            await peer.answer({ clientId, eventId: frame.eventId, outcome: { kind: 'next' } }, signal)
            continue
          }
          if (frame.event === 'user-questions/request') {
            const questions = clarificationQuestions(frame.request?.questions)
            if (questions) {
              // DSH broadcasts the waterfall once per answering Peer. Retain
              // it even if the phone has not opened this exact Session yet;
              // offer/show still require the corresponding ready binding.
              offer(state, clarificationEntry(state, frame.agentId, questions, { ...delivery, callId: frame.request?.wait?.callId }))
              continue
            }
          }
          const payload = frame.event === 'approval/request' ? payloadFor(frame, state.profile) : undefined
          if (payload) offer(state, { ...delivery, sessionId: frame.agentId, payload, answering: false })
          else await peer.answer({ clientId, eventId: frame.eventId, outcome: { kind: 'next' } }, signal)
        }
      } catch {
        if (!state.controller.signal.aborted) logger?.warn?.('Hermes interaction stream ended; reconnecting')
      } finally {
        controller.abort()
        for (const entry of state.byEvent.values()) retire(state, entry)
      }
      if (!state.controller.signal.aborted) {
        try { await delay(500, undefined, { signal: state.controller.signal }) } catch { break }
      }
    }
  }

  function attach(connection, device, profile) {
    if (closed || !device?.approvals || !connection || connection.signal.aborted) return
    const key = keyFor(connection, profile)
    const previous = attachments.get(key)
    if (previous) {
      if (previous.deviceId !== device.id || previous.connection.signal !== connection.signal) throw failure('Connection identity conflict', 403)
      return
    }
    const controller = new AbortController()
    const state = { connection, deviceId: device.id, device, profile, controller, pending: new Map(), byEvent: new Map(), sessions: new Map() }
    attachments.set(key, state)
    state.dispose = () => {
      controller.abort()
      connection.signal.removeEventListener('abort', state.dispose)
      if (attachments.get(key) === state) attachments.delete(key)
    }
    connection.signal.addEventListener('abort', state.dispose, { once: true })
    state.done = receive(state).finally(state.dispose)
    // Do not wait for upstream readiness here: the WebSocket must remain able to read requests.
  }

  function admitted({ connection, device, profile }) {
    if (!device?.approvals || !connection || connection.signal.aborted) return undefined
    const state = attachments.get(keyFor(connection, profile))
    return state?.deviceId === device.id && state.connection.signal === connection.signal && !state.controller.signal.aborted
      ? state : undefined
  }

  function bindSession(args, signal) {
    const { sessionId } = args
    const state = admitted(args)
    if (!state || !allowsSession(state, sessionId)) return
    const submitted = state.sessions.get(sessionId)?.submitted ?? new Set()
    const binding = { signal, ready: false, submitted }
    state.sessions.set(sessionId, binding)
    signal.addEventListener('abort', () => queueMicrotask(() => {
      // An authority snapshot can replace the follow stream on the same socket.
      if (state.sessions.get(sessionId) !== binding) return
      state.sessions.delete(sessionId)
      for (const entry of [...state.pending.values()]) {
        if (!entry.questions || entry.sessionId !== sessionId || entry.answering) continue
        retire(state, entry)
        if (entry.eventId && !entry.signal.aborted) {
          // Withdraw the old card, but retain the unanswered Host delivery.
          // A subsequent open gets a fresh prompt ID and the remaining batch.
          const { eventId, clientId, peer, signal: deliverySignal, callId } = entry
          offer(state, clarificationEntry(state, sessionId, entry.questions,
            { eventId, clientId, peer, signal: deliverySignal, callId }, entry.answers))
        }
      }
    }), { once: true })
    return binding
  }

  function syncSession(args, binding, projection, ready = false) {
    const state = admitted(args)
    const { sessionId } = args
    if (!state || state.sessions.get(sessionId) !== binding || binding.signal.aborted || !allowsSession(state, sessionId)) return
    const rows = new Map(continuedQuestions(projection).map(row => [row.callId, row.questions]))
    for (const callId of binding.submitted) {
      // Existing projection reads may finish after the answer RPC resolved.
      // Keep it withdrawn until the inbox or projection confirms the transition.
      if (!rows.delete(callId)) binding.submitted.delete(callId)
    }
    for (const entry of state.pending.values()) {
      if (!entry.questions || entry.sessionId !== sessionId || !entry.callId) continue
      const stillContinued = rows.delete(entry.callId)
      if (!entry.eventId && !stillContinued && !entry.answering) retire(state, entry)
    }
    for (const [callId, batch] of rows) {
      const questions = clarificationQuestions(batch)
      if (questions) offer(state, clarificationEntry(state, sessionId, questions, { callId, signal: state.controller.signal }))
    }
    if (ready) binding.ready = true
    if (binding.ready) {
      for (const entry of state.pending.values()) {
        if (entry.questions && entry.sessionId === sessionId) show(state, entry)
      }
    }
  }

  function pending(args, snapshot = false) {
    const state = admitted(args)
    if (!state || !allowsSession(state, args.sessionId)) return []
    return [...state.pending.values()]
      .filter(entry => entry.sessionId === args.sessionId && !entry.signal.aborted && !entry.answering
        && (snapshot || !entry.questions))
      .map(entry => {
        if (entry.questions) entry.inSnapshot = true
        return { ...entry.payload, choices: [...entry.payload.choices] }
      })
  }

  async function clarify(args, state) {
    const { method, params, signal } = args
    const generic = method === 'request.answer'
    const locking = method === 'clarify.lock'
    const id = generic ? params.id : params.prompt_id ?? params.request_id
    if (typeof id !== 'string' || !id || (params.prompt_id !== undefined && params.request_id !== undefined && params.prompt_id !== params.request_id)) {
      throw failure('A single clarification identity is required', 400)
    }
    const entry = state?.pending.get(id)
    const binding = entry && state.sessions.get(entry.sessionId)
    if (!entry?.questions || !binding || !allowsSession(state, entry.sessionId) || binding.signal.aborted || entry.signal.aborted || entry.answering
      || (params.session_id !== undefined && params.session_id !== entry.sessionId)
      || (!generic && !locking && params.session_id === undefined)
      || (params.execution_generation !== undefined && params.execution_generation !== EXECUTION_GENERATION)) {
      if (locking || generic) return { status: 'expired' }
      throw failure('Clarification is no longer pending for this connection and session', 409)
    }
    const raw = generic ? params.result?.answer : params.answer
    const answer = parseClarificationAnswer(entry.current.wire.qid, entry.current, raw)
    if (entry.lock !== undefined && entry.lock !== raw) throw failure('The question is already answered', 409)
    if (locking) {
      // The authority APK reconstructs one question and uses its prompt_id as qid.
      if (params.question_id !== id) throw failure('Unknown clarification question', 400)
      entry.lock = raw
      return { status: 'ok', remaining: [] }
    }
    signal?.throwIfAborted()
    const answers = [...entry.answers, answer]
    const barrier = args.afterReply ?? true
    if (answers.length < entry.questions.size) {
      const { eventId, clientId, peer, signal: deliverySignal, callId } = entry
      retire(state, entry, barrier)
      offer(state, clarificationEntry(state, entry.sessionId, entry.questions,
        { eventId, clientId, peer, signal: deliverySignal, callId }, answers), barrier)
      return { status: 'ok', resolved: 1 }
    }
    entry.answering = true
    const value = { answers }
    try {
      if (entry.eventId) {
        const { clientId, eventId } = entry
        await entry.peer.answer({ clientId, eventId, outcome: { kind: 'result', value } }, entry.signal)
      } else {
        const accepted = await dsh.call('userQuestions', 'answer', { agentId: entry.sessionId, callId: entry.callId, answer: value }, binding.signal)
        if (accepted !== true) throw failure('Clarification is no longer pending', 409)
        for (const attachment of attachments.values()) {
          if (attachment.profile !== state.profile) continue
          const target = attachment.sessions.get(entry.sessionId)
          if (!target) continue
          target.submitted.add(entry.callId)
          for (const pending of attachment.pending.values()) {
            if (pending.sessionId === entry.sessionId && pending.callId === entry.callId && !pending.eventId && pending !== entry) {
              retire(attachment, pending, pending.answering)
            }
          }
        }
      }
      retire(state, entry, barrier)
      return { status: 'ok', resolved: 1 }
    } catch (error) {
      retire(state, entry, barrier)
      if (error?.code === 'REPLY_QUEUED') throw failure('A reply is already pending for this clarification', 409)
      throw error
    }
  }

  async function rpc(args) {
    const { method, params = {}, signal } = args
    const clarification = CLARIFICATION_RPC.has(method)
    if (!clarification && method !== 'approval.pending' && method !== 'approval.respond') return undefined
    if (!args.device?.approvals) throw failure('Mobile interaction is not enabled for this device', 403)
    const state = admitted(args)
    if (clarification) return clarify({ ...args, params }, state)
    const sessionId = params.session_id
    if (typeof sessionId !== 'string' || !sessionId) throw failure('session_id is required', 400)
    if (method === 'approval.pending') {
      return { approvals: pending({ ...args, sessionId }).map(prompt => ({ ...prompt, session_id: sessionId, request_id: prompt.prompt_id })) }
    }
    const promptId = params.prompt_id ?? params.request_id
    if (typeof promptId !== 'string' || !promptId || (params.prompt_id && params.request_id && params.prompt_id !== params.request_id)) {
      throw failure('A single approval identity is required', 400)
    }
    if (!CHOICES.includes(params.choice) || params.all === true) throw failure('Only once and deny are supported', 400)
    const entry = state?.pending.get(promptId)
    if (entry?.payload.kind !== 'approval' || entry.sessionId !== sessionId || !allowsSession(state, sessionId) || entry.signal.aborted || entry.answering) {
      throw failure('Approval is no longer pending for this connection and session', 409)
    }
    // The old explicit request_id request is admitted only with the same per-delivery identity.
    // Canonical prompt_id requests must match the advertised execution generation.
    if ((params.prompt_id !== undefined || params.execution_generation !== undefined) && params.execution_generation !== EXECUTION_GENERATION) {
      throw failure('Approval execution generation changed', 409)
    }
    signal?.throwIfAborted()
    entry.answering = true
    try {
      const outcome = { kind: 'result', value: params.choice === 'once' ? 'allowed-once' : 'rejected' }
      await entry.peer.answer({ clientId: entry.clientId, eventId: entry.eventId, outcome }, entry.signal)
      // Gateway may also have withdrawn the delivery while the answer was on the wire.
      return { resolved: retire(state, entry) ? 1 : 0 }
    } catch (error) {
      // An unknown transport outcome must not leave a stale approval actionable.
      retire(state, entry)
      throw error
    }
  }

  async function close() {
    closed = true
    const active = [...attachments.values()]
    for (const state of active) state.dispose()
    await Promise.allSettled(active.map(state => state.done))
  }

  return { rpc, attach, bindSession, syncSession, pending, close }
}
