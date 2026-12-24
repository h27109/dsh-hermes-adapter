import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import WebSocket from 'ws'

const protocolPackage = '@deepseek-ai/dsh-api-gateway/stream-protocol'
const connectTimeoutMs = 10_000
const maxBufferedStreamBytes = 16 * 1024 * 1024
const maxBufferedStreamItems = 4_096
const endpointSegment = /^[A-Za-z0-9_$.-]+$/

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failure(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details })
}

function cancelled() {
  return new DOMException('The DSH operation was cancelled', 'AbortError')
}

function checkSignal(signal) {
  if (signal?.aborted) throw cancelled()
}

function waitFor(promise, signal) {
  if (!signal) return promise
  checkSignal(signal)
  let abort
  const stopped = new Promise((_, reject) => {
    abort = () => reject(cancelled())
    signal.addEventListener('abort', abort, { once: true })
  })
  return Promise.race([promise, stopped]).finally(() => signal.removeEventListener('abort', abort))
}

function validFailure(error) {
  return record(error) && typeof error.code === 'string' && typeof error.message === 'string' && record(error.details)
}

function endpointOf(namespace, method) {
  for (const part of [namespace, method]) {
    if (typeof part !== 'string' || !endpointSegment.test(part) || part === '.' || part === '..') {
      throw new TypeError('Invalid DSH endpoint segment')
    }
  }
  if (namespace === '$events') throw new TypeError('Use openInteractions for DSH events')
  return `${namespace}/${method}`
}

// The installed Gateway exports this parser. Ordinary Node runners outside the
// DSH installation can use the source-verified v0.2.2-rc.5 wire contract.
function fallbackFrame(text) {
  const frame = JSON.parse(text)
  if (record(frame) && typeof frame.streamId === 'string' && frame.streamId.length > 0) {
    const keys = Object.keys(frame).length
    if (frame.type === 'item' && (keys === 2 || (keys === 3 && Object.hasOwn(frame, 'value')))) return frame
    if (frame.type === 'end' && keys === 2) return frame
    if (frame.type === 'error' && keys === 3 && validFailure(frame.error) && Object.keys(frame.error).length === 3) return frame
  }
  throw new Error('Invalid DSH mux frame')
}

async function loadProtocol() {
  let carrier
  const missingModule = error => ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ENOENT'].includes(error.code)
  try {
    carrier = await import(protocolPackage)
  } catch (error) {
    if (!missingModule(error)) throw error
    const install = process.env.DSH_INSTALL_DIR
    if (install && isAbsolute(install)) {
      try {
        const require = createRequire(join(install, 'package.json'))
        carrier = await import(pathToFileURL(require.resolve(protocolPackage)).href)
      } catch (error) {
        if (!missingModule(error)) throw error
      }
    }
  }
  return carrier ?? {
    REMOTE_STREAM_MUX_PATH: '/api/remote.mux',
    REMOTE_EVENT_STREAM_ENDPOINT: '$events',
    REMOTE_EVENT_RESULT_ENDPOINT: '$events/result',
    REMOTE_EVENT_STREAM_PAYLOAD: { args: {} },
    parseRemoteStreamServerMessage: fallbackFrame,
  }
}

function parseMuxLocation(location, base, muxPath) {
  let target
  try {
    target = new URL(location ?? '', base)
  } catch {
    throw failure('dsh/protocol', 'Invalid DSH /connect redirect')
  }
  if (target.origin !== base.origin || target.pathname !== muxPath
    || target.username || target.password || target.search || target.hash) {
    throw failure('dsh/protocol', 'Unexpected DSH /connect redirect')
  }
  target.protocol = target.protocol === 'https:' ? 'wss:' : 'ws:'
  return target
}

function apiCookie(headers) {
  const cookies = headers.getSetCookie()
  const pair = cookies.length === 1 ? cookies[0].split(';', 1)[0].trim() : ''
  if (!/^[\w-]+=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(pair)) {
    throw failure('dsh/protocol', 'DSH /connect did not return a valid API cookie')
  }
  return pair
}

async function fetchDsh(url, options) {
  try {
    return await fetch(url, { ...options, redirect: 'manual' })
  } catch {
    checkSignal(options.signal)
    throw failure('dsh/transport', 'Could not reach the local DSH HTTP listener')
  }
}

async function exchange(ctx, protocol, interactions, signal) {
  let origin, connect
  try {
    origin = new URL(ctx.webServer.getOrigin())
    const cleanConnect = new URL('/connect', origin)
    connect = new URL(ctx.connection.authenticatedUrl(cleanConnect.href))
    if (!['http:', 'https:'].includes(origin.protocol) || connect.origin !== origin.origin
      || connect.pathname !== '/connect' || connect.username || connect.password || connect.hash) {
      throw new Error('Unexpected local origin')
    }
    connect.searchParams.set('interactions', interactions)
  } catch {
    throw failure('dsh/transport', 'Could not construct the local DSH /connect request')
  }
  const response = await fetchDsh(connect, {
    headers: { Origin: origin.origin },
    signal: AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)]),
  })
  await response.body?.cancel().catch(() => {})
  if (response.status !== 302) throw failure('dsh/http', `DSH /connect returned HTTP ${response.status}`)
  return {
    url: parseMuxLocation(response.headers.get('location'), connect, protocol.REMOTE_STREAM_MUX_PATH),
    origin: origin.origin,
    cookie: apiCookie(response.headers),
  }
}

// A slow consumer may interrupt its logical stream without closing unrelated
// streams. The bounded queue preserves the order of items preceding a Host end.
function streamQueue({ sendCancel, unregister, signal }) {
  const items = []
  let bufferedBytes = 0
  let terminal
  let waiting

  function finish(error, { discard = false, cancel = false } = {}) {
    if (terminal) return
    terminal = { error }
    if (discard) {
      items.length = 0
      bufferedBytes = 0
    }
    signal?.removeEventListener('abort', onAbort)
    unregister()
    if (cancel) sendCancel()
    if (waiting) {
      const reader = waiting
      waiting = undefined
      if (error) reader.reject(error)
      else reader.resolve({ done: true })
    }
  }

  function onAbort() {
    finish(cancelled(), { discard: true, cancel: true })
  }

  if (signal && !signal.aborted) signal.addEventListener('abort', onAbort, { once: true })

  return {
    finish,
    push(value, bytes) {
      if (terminal) return
      if (waiting) {
        const reader = waiting
        waiting = undefined
        reader.resolve({ done: false, value })
      } else if (bufferedBytes + bytes > maxBufferedStreamBytes || items.length >= maxBufferedStreamItems) {
        finish(failure('dsh/backpressure', 'DSH stream consumer fell behind'), { discard: true, cancel: true })
      } else {
        items.push({ value, bytes })
        bufferedBytes += bytes
      }
    },
    iterator: {
      [Symbol.asyncIterator]() { return this },
      async next() {
        try {
          checkSignal(signal)
        } catch (error) {
          onAbort()
          throw error
        }
        if (items.length) {
          const item = items.shift()
          bufferedBytes -= item.bytes
          return { done: false, value: item.value }
        }
        if (terminal) {
          if (terminal.error) throw terminal.error
          return { done: true }
        }
        if (waiting) throw new Error('DSH stream has one consumer')
        return new Promise((resolve, reject) => { waiting = { resolve, reject } })
      },
      async return() {
        finish(undefined, { discard: true, cancel: true })
        items.length = 0
        bufferedBytes = 0
        terminal = {}
        return { done: true }
      },
    },
  }
}

function muxPeer(protocol, { url, origin, cookie }, signal, invalidate) {
  const streams = new Map()
  const ready = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  let terminal
  let socket

  function stop(error) {
    if (terminal) return
    terminal = error
    invalidate?.()
    ready.reject(error)
    for (const stream of streams.values()) stream.finish(error, { discard: true })
    socket.terminate()
  }

  function onAbort() { stop(cancelled()) }

  try {
    socket = new WebSocket(url, {
      headers: { Cookie: cookie },
      origin,
      followRedirects: false,
      handshakeTimeout: connectTimeoutMs,
    })
  } catch {
    throw failure('dsh/transport', 'Could not open the DSH WebSocket')
  }
  socket.once('open', () => ready.resolve())
  socket.on('error', () => stop(failure('dsh/transport', 'DSH WebSocket failed')))
  socket.once('close', () => {
    signal.removeEventListener('abort', onAbort)
    stop(failure('dsh/transport', 'DSH WebSocket closed'))
    stopped.resolve()
  })
  socket.on('message', (data, binary) => {
    let frame
    try {
      if (binary) throw new Error('Binary frame')
      frame = protocol.parseRemoteStreamServerMessage(data.toString())
    } catch {
      stop(failure('dsh/protocol', 'Invalid DSH mux message'))
      return
    }
    const stream = streams.get(frame.streamId)
    if (!stream) return
    if (frame.type === 'item') stream.push(frame.value, data.length)
    else if (frame.type === 'end') stream.finish()
    else stream.finish(failure(frame.error.code, frame.error.message, frame.error.details))
  })
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })

  function send(text) {
    if (terminal) throw terminal
    if (socket.readyState !== WebSocket.OPEN) throw failure('dsh/transport', 'DSH WebSocket is unavailable')
    try {
      socket.send(text, error => {
        if (error) stop(failure('dsh/transport', 'Could not write to the DSH WebSocket'))
      })
    } catch {
      const error = failure('dsh/transport', 'Could not write to the DSH WebSocket')
      stop(error)
      throw error
    }
  }

  return {
    ready: ready.promise,
    stopped: stopped.promise,
    get active() { return terminal === undefined },
    async close() {
      stop(cancelled())
      await stopped.promise
    },
    async call(endpoint, args, signal) {
      checkSignal(signal)
      if (terminal) throw terminal
      const rpcId = randomUUID()
      const body = JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } })
      const response = await fetchDsh(new URL(`/api/${endpoint}`, origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
        body,
        signal,
      })
      if (!response.ok) {
        if (response.status === 401) stop(failure('dsh/http', 'DSH API Peer expired'))
        await response.body?.cancel().catch(() => {})
        throw failure('dsh/http', `DSH API returned HTTP ${response.status}`)
      }
      if (response.headers.get('content-type')?.startsWith('multipart/form-data')) {
        await response.body?.cancel().catch(() => {})
        throw failure('dsh/protocol', 'This DSH endpoint requires a binary response decoder')
      }
      let envelope
      try {
        envelope = await response.json()
      } catch {
        checkSignal(signal)
        throw failure('dsh/protocol', 'Invalid DSH JSON response')
      }
      if (record(envelope) && envelope.type === 'server-response' && envelope.rpcId === rpcId && record(envelope.result)) {
        if (envelope.result.ok === true) return envelope.result.value
        const error = envelope.result.error
        if (envelope.result.ok === false && validFailure(error)) throw failure(error.code, error.message, error.details)
      }
      throw failure('dsh/protocol', 'Invalid or mismatched DSH RPC response')
    },
    stream(endpoint, payload, signal) {
      checkSignal(signal)
      const streamId = randomUUID()
      const open = JSON.stringify({ type: 'open', streamId, endpoint, payload })
      const stream = streamQueue({
        signal,
        unregister: () => streams.delete(streamId),
        sendCancel: () => {
          if (terminal || socket.readyState !== WebSocket.OPEN) return
          try { send(JSON.stringify({ type: 'cancel', streamId })) } catch { /* stop handled the transport failure */ }
        },
      })
      streams.set(streamId, stream)
      try {
        send(open)
      } catch (error) {
        stream.finish(error)
        throw error
      }
      return stream.iterator
    },
  }
}

/** Connect to this Host through the installed DSH Web carrier. */
export function createDshClient({ ctx, logger }) {
  const peers = new Set()
  const pending = new Set()
  const lifetime = new AbortController()
  let protocolPromise
  let ordinary
  let closing

  function openPeer(interactions, signal, invalidate) {
    const connection = (async () => {
      checkSignal(signal)
      const protocol = await (protocolPromise ??= loadProtocol())
      checkSignal(signal)
      const auth = await exchange(ctx, protocol, interactions, signal)
      const peer = muxPeer(protocol, auth, signal, invalidate)
      peers.add(peer)
      void peer.stopped.then(() => peers.delete(peer))
      await peer.ready
      return { peer, protocol }
    })()
    pending.add(connection)
    void connection.then(() => pending.delete(connection), () => pending.delete(connection))
    return connection
  }

  function getOrdinary(signal) {
    checkSignal(signal)
    if (!ordinary) {
      const connecting = openPeer('none', lifetime.signal, forget)
      ordinary = connecting
      function forget() { if (ordinary === connecting) ordinary = undefined }
      void connecting.catch(forget)
    }
    return waitFor(ordinary, signal)
  }

  function operationSignal(signal) {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
  }

  async function openInteractions(signal) {
    const peerLifetime = operationSignal(signal)
    const { peer, protocol } = await openPeer('answer', peerLifetime)
    try {
      const iterator = peer.stream(protocol.REMOTE_EVENT_STREAM_ENDPOINT, protocol.REMOTE_EVENT_STREAM_PAYLOAD, peerLifetime)
      const first = await waitFor(iterator.next(), AbortSignal.timeout(connectTimeoutMs))
      checkSignal(peerLifetime)
      const ready = first.value
      if (first.done || ready?.type !== 'ready' || typeof ready.clientId !== 'string' || !ready.clientId
        || typeof ready.host?.home !== 'string') throw failure('dsh/protocol', 'Invalid DSH event stream opening')
      const delivered = new Set()
      const events = (async function* () {
        try {
          yield ready
          for await (const event of iterator) {
            if (event?.type === 'waterfall' && typeof event.eventId === 'string') delivered.add(event.eventId)
            if (event?.type === 'cancel') delivered.delete(event.eventId)
            yield event
          }
        } finally {
          delivered.clear()
          await peer.close()
        }
      })()
      // An early return before the first next() still owns the API Peer.
      return {
        events: {
          [Symbol.asyncIterator]() { return this },
          next: () => events.next(),
          async return() {
            await peer.close()
            return events.return()
          },
        },
        async answer({ clientId, eventId, outcome }, signal) {
          checkSignal(peerLifetime)
          if (!peer.active || clientId !== ready.clientId || !delivered.has(eventId)) {
            throw failure('dsh/interaction-unavailable', 'DSH event is unavailable on this interaction connection')
          }
          const answerSignal = signal ? AbortSignal.any([peerLifetime, signal]) : peerLifetime
          const result = await peer.call(protocol.REMOTE_EVENT_RESULT_ENDPOINT, { clientId, eventId, outcome }, answerSignal)
          delivered.delete(eventId)
          return result
        },
      }
    } catch (error) {
      await peer.close()
      throw error
    }
  }

  const client = {
    async call(namespace, method, args, signal) {
      const endpoint = endpointOf(namespace, method)
      if (!record(args)) throw new TypeError('DSH call requires named arguments')
      const operation = operationSignal(signal)
      const { peer } = await getOrdinary(operation)
      return peer.call(endpoint, args, operation)
    },
    async stream(namespace, method, args, signal) {
      const endpoint = endpointOf(namespace, method)
      if (!record(args)) throw new TypeError('DSH stream requires named arguments')
      const operation = operationSignal(signal)
      const { peer } = await getOrdinary(operation)
      return peer.stream(endpoint, { args }, operation)
    },
    openInteractions,
    close() {
      if (closing) return closing
      lifetime.abort()
      closing = (async () => {
        await Promise.allSettled(pending)
        await Promise.all([...peers].map(peer => peer.close()))
      })()
      return closing
    },
  }
  // Read the current Agent's catalog, or the standing preset of a cold/draft
  // Session. DSH 0.2.2-rc.5 CommandRuntime.list uses its argument solely as a
  // scoped-layer key; the preset lease provides that key without resuming an Agent.
  const commands = ctx.get?.('commands')
  const agents = ctx.get?.('agents')
  const presets = ctx.get?.('agentPresets')
  const workingDirectory = ctx.workingDirectory
  client.skillFiles = () => {
    const fs = ctx.get?.('fs')
    if (!fs) return undefined
    const home = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')
    const expanded = home === '~' || /^~[/\\]/u.test(home) ? join(homedir(), home.slice(2)) : home
    return { fs, root: resolve(expanded, 'skills') }
  }
  client.withProfileSkills = async (signal, use) => {
    const operation = operationSignal(signal)
    const registry = ctx.get?.('skills')
    if (!registry) throw Object.assign(new Error('DSH skill registry is unavailable'), { status: 503 })
    const lease = await presets?.acquireScope()
    try {
      checkSignal(operation)
      // There is no workspace selector on the App's profile-wide Skills page.
      const options = { scope: lease?.key, signal: operation }
      return await use({
        list: () => registry.list(options),
        get: name => registry.get(name, options),
        snapshot: () => registry.snapshot(options),
      })
    } finally {
      await lease?.[Symbol.asyncDispose]()
    }
  }
  if (commands && agents) {
    client.discoverCatalog = async (session, signal) => {
      const operation = operationSignal(signal)
      checkSignal(operation)
      const agent = session ? agents.get(session.sessionId) : undefined
      let lease
      try {
        if (!agent && presets) {
          try {
            lease = await presets.acquireScope(session?.projections?.values?.agentPreset ?? undefined)
          } catch {
            checkSignal(operation)
            logger?.warn?.('Hermes command catalog could not acquire the preset scope')
          }
        }
        checkSignal(operation)
        const scope = agent ?? lease?.key
        const native = commands.list(scope)
        let skills = []
        try {
          const registry = (agent ? presets?.serviceFor(agent, 'skills') : undefined) ?? ctx.get?.('skills')
          if (registry) {
            const cwd = (agent && typeof workingDirectory?.get === 'function' ? workingDirectory.get(agent.session) : undefined)
              ?? session?.cwd ?? workingDirectory?.defaultDirectory
            skills = (await registry.list({ scope, cwd, signal: operation }))
              .filter(skill => skill.invocation.userInvocable)
              .map(skill => ({ name: skill.name, description: skill.description }))
          }
        } catch {
          checkSignal(operation)
          logger?.warn?.('Hermes skill discovery failed; retaining the native command menu')
        }
        checkSignal(operation)
        return { commands: native, skills }
      } finally {
        await lease?.[Symbol.asyncDispose]()
      }
    }
  }
  // The conversation router authorizes the Session first. Read the local job
  // registry without activating its Agent or consuming the model's output cursor.
  client.listProcesses = async (sessionId, signal) => {
    if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('DSH process list requires a session ID')
    const operation = operationSignal(signal)
    checkSignal(operation)
    const jobs = ctx.get?.('jobs')
    if (!jobs) return []
    const tailLimit = 2048
    return jobs.list(sessionId)
      .filter(job => job.owner === sessionId && ['bash', 'pwsh'].includes(job.kind))
      .map(job => {
        const row = { jobId: job.id, label: job.label, status: job.status }
        // Bash and PowerShell store the completed process exit code as its
        // terminal detail, possibly followed by a sandbox diagnostic.
        if (job.status === 'completed') {
          const match = /^exit code: (-?\d+)(?:;|$)/u.exec(job.detail ?? '')
          if (match && Number.isSafeInteger(Number(match[1]))) row.exitCode = Number(match[1])
        }
        if (job.output.total > 0) {
          const from = Math.max(job.output.earliest, job.output.total - tailLimit)
          const { chunks } = jobs.readAt(job.id, from, sessionId)
          // A read starting inside a retained chunk returns it whole.
          row.outputTail = chunks.map(chunk => chunk.text).join('').slice(-tailLimit)
        }
        return row
      })
  }
  // Expose only the metadata of registered pi-ai authorization records. The
  // credential owner's secret grant and arbitrary record keys remain internal.
  const authorization = ctx.get?.('authorization')
  const credentialStore = ctx.get?.('credentials') ?? ctx.credentials
  const isModelAuthorization = key => typeof key === 'string' && /^llm-pi-ai\/[a-z0-9][a-z0-9-]*$/.test(key)
  if (authorization?.list && credentialStore?.describeRecord) {
    client.listAuthorizations = () => authorization.list().filter(entry => isModelAuthorization(entry.key))
      .map(({ key, label, methods, inFlight }) => ({ key, label, methods, inFlight }))
    client.describeCredentialRecord = async (key, signal) => {
      const operation = operationSignal(signal)
      checkSignal(operation)
      if (!isModelAuthorization(key) || !authorization.list().some(entry => entry.key === key)) {
        throw Object.assign(new Error('Unknown provider authorization'), { status: 404 })
      }
      const { configured, kind, writable } = await credentialStore.describeRecord(key)
      checkSignal(operation)
      return { configured, kind, writable }
    }
  }
  // Native model settings use the real Host catalog and selection owners. The
  // early catalog check prevents an arbitrary route from reaching an adapter.
  const controller = ctx.sessionController
  const llm = ctx.get?.('llm')
  const defaultModel = ctx.get?.('agentDefaultModel')
  if (typeof defaultModel?.currentSelection === 'function') {
    client.defaultModelSelection = () => defaultModel.currentSelection()
  }
  async function validateSelection(selection, signal) {
    checkSignal(signal)
    const { provider, model, reasoningEffort } = selection
    const selected = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    const catalog = await controller.modelCatalog()
    checkSignal(signal)
    const item = catalog.groups.find(group => group.id === provider)?.models.find(row => row.id === model)
    if (!item || reasoningEffort !== undefined && !item.reasoning?.efforts.some(effort => effort.id === reasoningEffort)) {
      throw Object.assign(new Error('Model or reasoning effort is unavailable'), { status: 400, rpcCode: -32602 })
    }
    try {
      await llm.resolveCallConfig(selected, signal)
    } catch (error) {
      checkSignal(signal)
      throw Object.assign(new Error('Model selection is unavailable'), { status: 409, rpcCode: -32000 })
    }
    checkSignal(signal)
    return selected
  }
  if (typeof llm?.resolveModelInfo === 'function') {
    client.describeModel = async (provider, model, signal) => {
      const operation = operationSignal(signal)
      const info = await llm.resolveModelInfo(provider, model, operation)
      return { context: info.context, inputModalities: info.inputModalities, reasoning: info.reasoning, defaultMaxTokens: info.defaultMaxTokens }
    }
  }
  if (typeof defaultModel?.currentSelection === 'function' && typeof controller?.modelCatalog === 'function' && llm?.resolveCallConfig) {
    client.saveDefaultModel = async (selection, signal) => {
      const operation = operationSignal(signal)
      const selected = await validateSelection(selection, operation)
      // A listener installed during bundle HMR inherits that transaction's
      // async context. Enter the normal DSH Remote settings carrier for the
      // persistent write so ConfigEditor starts its own transaction.
      const settings = await client.call('settings', 'describe', {}, operation)
      const view = settings.namespaces.find(namespace => namespace.ns === 'agent-default-model')
      if (!settings.writable || !view || !Number.isInteger(view.revision)) {
        throw Object.assign(new Error('Default model settings are not writable'), { status: 403 })
      }
      const ops = [
        { op: 'set', path: ['provider'], value: selected.provider },
        { op: 'set', path: ['model'], value: selected.model },
        selected.reasoningEffort === undefined ? { op: 'unset', path: ['reasoningEffort'] }
          : { op: 'set', path: ['reasoningEffort'], value: selected.reasoningEffort },
      ]
      try {
        await client.call('settings', 'mutate', { ns: view.ns, ops, expectedRevision: view.revision }, operation)
      } catch (error) {
        checkSignal(operation)
        throw Object.assign(new Error(error?.code === 'settings/conflict' ? 'Default model settings changed; refresh and retry' : 'DSH could not save the default model'), { status: 409 })
      }
      const saved = defaultModel.currentSelection()
      if (saved.provider !== selected.provider || saved.model !== selected.model || saved.reasoningEffort !== selected.reasoningEffort) {
        throw Object.assign(new Error('DSH did not apply the requested default model selection'), { status: 409 })
      }
      return saved
    }
  }
  const workspaceRegistry = ctx.get?.('workspaceRegistry')
  if (workspaceRegistry?.get) {
    client.sessionMarks = () => ({
      archived: new Set(workspaceRegistry.archivedSessionIds),
      pinned: new Set(workspaceRegistry.pinnedSessionIds),
    })
    client.sessionInWorkspaces = (sessionId, workspaceIds) =>
      workspaceIds.some(workspaceId => workspaceRegistry.get(workspaceId)?.sessionIds.includes(sessionId))
    client.ensureWorkspaceMembership = async ({ workspaceId, sessionId, cwd, sourceSessionId }, signal) => {
      const operation = operationSignal(signal)
      checkSignal(operation)
      const workspace = workspaceRegistry.get(workspaceId)
      const matches = sourceSessionId === undefined ? workspace?.path === cwd : workspace?.sessionIds.includes(sourceSessionId)
      if (!workspace || !matches) throw failure('workspace/not-found', 'The requested DSH workspace is unavailable')
      if (!workspace.sessionIds.includes(sessionId)) await workspace.attachSession(sessionId)
      checkSignal(operation)
      if (workspaceRegistry.get(workspaceId) !== workspace || !workspace.sessionIds.includes(sessionId)) {
        throw failure('session/workspace-attach-failed', 'DSH did not confirm the session workspace membership')
      }
    }
  }

  const sessions = ctx.get?.('sessions')
  const persistence = ctx.get?.('sessionPersistence')
  const projections = ctx.get?.('sessionProjections')
  const projectionCache = ctx.get?.('sessionProjectionCache')
  if (sessions?.get && persistence?.stat) {
    client.lookupSession = async (sessionId, signal) => {
      const operation = operationSignal(signal)
      checkSignal(operation)
      const live = sessions.get(sessionId)
      const stored = live ? undefined : await persistence.stat(sessionId, { signal: operation })
      checkSignal(operation)
      const header = live?.header ?? stored?.header
      if (!header || header.id !== sessionId || header.origin === 'subagent' || (!live && header.cwd === undefined)) return undefined
      let hints
      try {
        const keys = projections?.summaryKeys()
        hints = live ? projections?.snapshot(live, keys) : projectionCache?.cachedSnapshot(header, keys)
          ?? projectionCache?.cachedPredecessorTitle(header)
      } catch {
        logger?.warn?.('Hermes Session summary projection unavailable')
      }
      const agent = live && agents?.get(sessionId)
      return {
        sessionId, cwd: header.cwd, parentSessionId: header.parentSession, createdAt: header.createdAt,
        updatedAt: Math.max(header.createdAt, hints?.values.sessionListMetadata?.lastPromptAt ?? 0),
        agentAvailable: Boolean(agent), running: agent?.status === 'running', blank: hints?.values.sessionListMetadata?.blank ?? false,
        archived: workspaceRegistry?.archivedSessionIds?.includes(sessionId),
        pinned: workspaceRegistry?.pinnedSessionIds?.includes(sessionId),
        ...(hints ? { projections: { kind: live ? 'sequenced' : 'cached', asOfSeq: hints.asOfSeq, values: hints.values } } : {}),
      }
    }
  }

  // Trusted Host callers authorize the ordinary Session before resolving its Agent.
  if (typeof controller?.resolveAgent === 'function') {
    async function resolveAgent(sessionId, signal) {
      checkSignal(signal)
      const result = await controller.resolveAgent(sessionId)
      checkSignal(signal)
      if ('error' in result) throw result.error
      return result.agent
    }
    client.activateSession = async (sessionId, signal) => {
      await resolveAgent(sessionId, operationSignal(signal))
    }
    if (typeof controller.modelCatalog === 'function' && llm?.resolveCallConfig) {
      client.selectSessionModel = async (sessionId, selection, signal) => {
        const operation = operationSignal(signal)
        const selected = await validateSelection(selection, operation)
        const agent = await resolveAgent(sessionId, operation)
        // Agent.model.select appends the durable model/selection event without
        // saving a deployment-wide default as sessionController.selectModel does.
        agent.model.select(selected)
        return selected
      }
    }
    if (typeof workingDirectory?.set === 'function') {
      client.setCwd = async (sessionId, path, signal) => {
        if (typeof sessionId !== 'string' || !sessionId || typeof path !== 'string' || !isAbsolute(path)) {
          throw new TypeError('DSH directory change requires a session ID and an absolute path')
        }
        const operation = operationSignal(signal)
        return workingDirectory.set(await resolveAgent(sessionId, operation), path, operation)
      }
    }
  }
  if (typeof controller?.fork === 'function') {
    client.forkSession = async (sessionId, atSeq, signal) => {
      if (typeof sessionId !== 'string' || !sessionId || atSeq !== undefined && (!Number.isSafeInteger(atSeq) || atSeq < 0)) {
        throw new TypeError('DSH branch requires a session ID and a non-negative event boundary')
      }
      const operation = operationSignal(signal)
      checkSignal(operation)
      const request = { sessionId, ...(atSeq === undefined ? {} : { atSeq }) }
      const result = await controller.fork(request)
      if (!record(result) || typeof result.sessionId !== 'string' || !result.sessionId) {
        throw failure('dsh/protocol', 'DSH branch did not return a SessionId')
      }
      return result.sessionId
    }
  }
  return client
}
