import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { PLUGIN_HTTP, PLUGIN_RPC, SESSION_ATTACH_METHODS, SESSION_CONFLICT_REASONS, SKILL_HTTP } from './routes.mjs'

const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const PUBLIC_ID = /^~([a-z0-9][a-z0-9_-]{0,63})~([A-Za-z0-9_-]+)$/
const BODY_LIMIT = 8 * 1024 * 1024
const TIMEOUT = 10_000
const PLUGIN_CHANGE_TIMEOUT = 120_000
const SESSION_KEYS = new Set([
  'session_id', 'stored_session_id', 'parent_session_id', 'target_session_id',
  'branched_session_id', 'source_session_id', 'sessionId', 'storedSessionId',
])
const SESSION_LISTS = new Set(['session_ids', 'scoped_session_ids', 'sessionIds'])
const PROJECT_KEYS = new Set(['project_id', 'workspace_id', 'workspaceId', 'active_id'])
const APPROVAL_KEYS = new Set(['prompt_id', 'request_id'])
const PENDING_KEYS = new Set(['approvals', 'prompts', 'open_requests', 'pending_connection'])
const NESTED_DTOS = new Set([
  'session', 'sessions', 'snapshot', 'receipt', 'result', 'events', 'payload',
  'project', 'projects', 'repos', 'groups', 'previewSessions', 'last_session', 'canonical_session',
  'worker_session', 'info', 'pagination', 'ref', 'pending', 'approvals', 'prompts', 'open_requests',
  'messages', 'display_messages', 'processes',
])
const CURSOR_KEYS = new Set(['cursor', 'next_cursor', 'prev_cursor', 'previous_cursor', 'before', 'after'])
const PROJECT_ID_METHODS = new Set([
  'projects.get', 'projects.update', 'projects.delete', 'projects.set_active', 'projects.tree',
])
const REMOTE_RPC = new Set([
  'ping', 'gateway.ping', 'runtime.describe', 'client.capabilities', 'gateway.capabilities',
  ...SESSION_ATTACH_METHODS, 'session.active_list', 'session.list', 'session.history',
  'session.detach', 'session.events.since', 'session.interrupt', 'session.cwd.set', 'session.title', 'session.compress', 'session.mutate',
  'session.status', 'session.control.read', 'session.usage', 'session.stats', 'process.list', 'rollback.list', 'delegation.status',
  'prompt.submit', 'approval.pending', 'approval.respond', 'clarify.lock', 'clarify.respond', 'request.answer',
  'commands.catalog', 'complete.slash', 'command.dispatch', 'slash.exec',
  'model.options', 'config.get', 'config.set', ...PLUGIN_RPC,
  'projects.list', 'projects.get', 'projects.for_cwd', 'projects.tree', 'projects.project_sessions',
  'projects.set_active', 'projects.create', 'projects.update', 'projects.delete', 'complete.path',
])
const REMOTE_HTTP = new Map([
  ['/api/sessions', new Set(['GET'])],
  ['/api/sessions/search', new Set(['GET'])],
  ['/api/chat/workspaces', new Set(['GET'])],
  ['/api/profiles/projects/tree', new Set(['GET'])],
  ['/api/files', new Set(['GET'])],
  ['/api/files/mkdir', new Set(['POST'])],
  ['/api/cron/jobs', new Set(['GET'])],
  ['/api/model/info', new Set(['GET'])],
  ['/api/model/auxiliary', new Set(['GET'])],
  ['/api/model/recommended-default', new Set(['GET'])],
  ['/api/model/moa', new Set(['GET', 'PUT'])],
  ['/api/model/set', new Set(['POST'])],
  ['/api/env', new Set(['GET', 'PUT', 'DELETE'])],
  ['/api/providers/oauth', new Set(['GET'])],
  ['/api/providers/validate', new Set(['POST'])],
])
const SESSIONS_PATH = /^(\/api\/sessions\/)([^/]+)(\/(?:messages|mutation-snapshot))?$/
const SCHEDULE_PATH = /^(\/api\/cron\/jobs\/)([^/]+)$/
const MODEL_WRITES = new Set(['/api/model/set', '/api/model/moa', '/api/env', '/api/providers/validate'])
const SKILL_WRITES = new Set(['/api/skills', '/api/skills/content', '/api/skills/toggle'])

function isPluginWrite(method, params) {
  return method === 'plugins.manage' && params?.action != null && params.action !== 'list'
}

function routeError(message, status = 400, rpcCode = -32602) {
  return Object.assign(new Error(message), { status, rpcCode })
}

function forbidden() {
  return routeError('Device is not authorized for this operation', 403, -32003)
}

function unavailable() {
  return routeError('Profile backend is unavailable', 503, -32053)
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function interaction(method) {
  return typeof method === 'string' && (
    /^(?:approval|clarify|request)\./.test(method) || ['approval', 'clarify'].includes(method)
  )
}

function validId(value) {
  return typeof value === 'string' && PROFILE_ID.test(value)
}

function normalizeProfiles(entries, defaultProfile, local) {
  const profiles = new Map()
  const endpoints = new Set()
  const instanceIds = new Set()
  let localProfile
  if (!isRecord(entries)) throw new TypeError('profiles must be a profile map')
  for (const [id, value] of Object.entries(entries)) {
    if (!validId(id) || !isRecord(value) || !['local', 'remote'].includes(value.backend)) {
      throw new TypeError('Invalid profile configuration')
    }
    const config = { ...value, id, label: value.label ?? id }
    if (config.backend === 'local') {
      if (localProfile || typeof local?.http !== 'function' || typeof local?.rpc !== 'function') {
        throw new TypeError('A profile router can use only one local backend')
      }
      localProfile = config
    } else {
      const endpoint = new URL(config.endpoint)
      const isLoopback = endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]' || endpoint.hostname.startsWith('127.') && /^127\.\d+\.\d+\.\d+$/.test(endpoint.hostname)
      if ((!isLoopback || endpoint.protocol !== 'http:') && endpoint.protocol !== 'https:') {
        throw new TypeError('A profile backend must use loopback HTTP or HTTPS')
      }
      if (endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash) {
        throw new TypeError('A profile backend endpoint must be an origin')
      }
      config.endpoint = endpoint.origin
      config.upstreamProfile ??= id
      const required = [config.instanceId, config.expectedDshProfile, config.credentialRef]
      if (config.readOnlyCredentialRef !== undefined) required.push(config.readOnlyCredentialRef)
      if (!validId(config.upstreamProfile) || required.some(value => typeof value !== 'string' || !value)
        || endpoints.has(config.endpoint) || instanceIds.has(config.instanceId)) {
        throw new TypeError('A profile backend requires a unique origin and instance identity, a DSH profile, and a credential reference')
      }
      endpoints.add(config.endpoint)
      instanceIds.add(config.instanceId)
    }
    profiles.set(id, config)
  }
  if (!profiles.has(defaultProfile)) throw new TypeError('defaultProfile must name a configured profile')
  return { profiles, localProfile }
}

function summary(profile, isDefault, running, selection) {
  return {
    name: profile.id,
    path: `/profiles/${profile.id}`,
    display_name: profile.label,
    description: profile.description ?? '',
    description_auto: false,
    distribution_name: null,
    distribution_source: null,
    distribution_version: null,
    gateway_running: running,
    has_alias: false,
    has_env: false,
    is_default: isDefault,
    model: typeof selection?.model === 'string' ? selection.model : null,
    provider: typeof selection?.provider === 'string' ? selection.provider : null,
    skill_count: 0,
  }
}

function row(profile, isDefault) {
  return { name: profile.id, path: `/profiles/${profile.id}`, display_name: profile.label, is_default: isDefault }
}

function decodeSegment(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw routeError('Invalid session identifier')
  }
}

function publicId(profile, id) {
  return `~${profile.id}~${Buffer.from(JSON.stringify([profile.instanceId, id])).toString('base64url')}`
}

function parsePublicId(value, profiles, localProfile) {
  if (typeof value !== 'string' || !value || value.length > 4096) throw routeError('Invalid resource identifier')
  if (!value.startsWith('~')) return { owner: localProfile?.id, id: value }
  const match = PUBLIC_ID.exec(value)
  const profile = profiles.get(match?.[1])
  if (profile?.backend !== 'remote') throw routeError('Invalid resource identifier')
  try {
    const [instanceId, id] = JSON.parse(Buffer.from(match[2], 'base64url').toString())
    if (typeof id !== 'string' || !id || profile.instanceId !== instanceId || publicId(profile, id) !== value) {
      throw new Error('Invalid identifier')
    }
    return { owner: profile.id, id }
  } catch {
    throw routeError('Invalid resource identifier')
  }
}

function isResourceKey(key, method) {
  return SESSION_KEYS.has(key) || PROJECT_KEYS.has(key) || (key === 'id' && (PROJECT_ID_METHODS.has(method) || method === 'request.answer'))
    || (key === 'question_id' && method === 'clarify.lock') || (APPROVAL_KEYS.has(key) && interaction(method))
}

function selectRouting(args, profiles, localProfile, activeProfile) {
  const query = args.query instanceof URLSearchParams ? new URLSearchParams(args.query) : new URLSearchParams()
  const body = isRecord(args.body) ? { ...args.body } : args.body
  const params = isRecord(args.params) ? { ...args.params } : args.params
  // The Android catalog observer uses an empty runtime ID before a chat attaches.
  if (['commands.catalog', 'complete.slash', 'model.options', 'config.get'].includes(args.method) && params?.session_id === '') delete params.session_id
  const schedulePath = args.method === 'GET' && SCHEDULE_PATH.exec(args.path ?? '')
  const scheduleRead = args.method === 'GET' && (args.path === '/api/cron/jobs' || Boolean(schedulePath))
  // A single empty cron profile has the same meaning as an omitted profile.
  if (scheduleRead && query.getAll('profile').length === 1 && query.get('profile') === '') query.delete('profile')
  const explicit = [...query.getAll('profile'), body?.profile, params?.profile]
    .filter(value => value !== undefined && value !== null)
  if (explicit.some(value => !validId(value) || value !== explicit[0])) throw routeError('Invalid or conflicting profile')
  const sessionPath = args.path !== '/api/sessions/search' && SESSIONS_PATH.exec(args.path ?? '')
  const owners = new Set()
  const decode = (value) => {
    const { id, owner } = parsePublicId(value, profiles, localProfile)
    if (!owner) throw routeError('Invalid resource identifier')
    owners.add(owner)
    return id
  }
  let path = args.path
  const resourcePath = sessionPath || schedulePath
  if (resourcePath) {
    const segment = decode(decodeSegment(resourcePath[2]))
    if (segment === '.' || segment === '..' || /[\\/\\\\]/.test(segment)) throw routeError('Invalid resource identifier')
    path = `${resourcePath[1]}${encodeURIComponent(segment)}${resourcePath[3] ?? ''}`
  }
  for (const key of new Set(query.keys())) {
    if (!isResourceKey(key, args.method)) continue
    const values = query.getAll(key)
    if (values.length !== 1) throw routeError('Conflicting resource identifiers')
    query.set(key, decode(values[0]))
  }
  for (const value of [body, params]) {
    if (!isRecord(value)) continue
    for (const key of Object.keys(value)) {
      if (value[key] != null && isResourceKey(key, args.method)) value[key] = decode(value[key])
    }
  }
  const [owner] = owners
  if (owners.size > 1 || (owner && explicit.length && explicit[0] !== owner)) {
    throw routeError('Resource belongs to another profile', 403, -32003)
  }
  const id = explicit[0] ?? owner ?? activeProfile
  const profile = profiles.get(id)
  if (!profile) throw forbidden()
  return { profile, query, body, params, path, sessionPath, schedulePath, scheduleRead }
}

function translateRemote(value, profile, allowed, context) {
  if (Array.isArray(value)) return value.map(item => translateRemote(item, profile, allowed, context))
  if (!isRecord(value)) return value
  const encode = (id) => typeof id === 'string' && id ? publicId(profile, id) : id
  const approvalPayload = ['approvalPayload', 'approvals', 'prompts', 'open_requests'].includes(context)
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    if (!allowed && PENDING_KEYS.has(key)) return [key, Array.isArray(item) ? [] : null]
    if ((key === 'profile' || key === 'profile_id' || key === 'profile_name') && typeof item === 'string') return [key, profile.id]
    const rowId = key === 'id' && ['session', 'sessions', 'project', 'projects', 'previewSessions'].includes(context)
    const approvalId = approvalPayload && APPROVAL_KEYS.has(key)
    if (rowId || approvalId || SESSION_KEYS.has(key) || PROJECT_KEYS.has(key) || (CURSOR_KEYS.has(key) && typeof item === 'string')) {
      return [key, encode(item)]
    }
    if ((SESSION_LISTS.has(key) || (approvalPayload && key === 'request_ids')) && Array.isArray(item)) {
      return [key, item.map(encode)]
    }
    if (key === 'events' && !allowed && Array.isArray(item)) item = item.filter(event => !interaction(event?.type))
    if (NESTED_DTOS.has(key)) {
      const nested = key === 'payload' && interaction(value.type) ? 'approvalPayload' : key
      return [key, translateRemote(item, profile, allowed, nested)]
    }
    return [key, item]
  }))
}

function unwrapCursors(profile, profiles, localProfile, query, params, body) {
  for (const key of CURSOR_KEYS) {
    const unwrap = (value) => {
      if (typeof value !== 'string' || !value) return value
      // Numeric offsets are intrinsic to the request. Opaque cursors are scoped.
      if (/^\d+$/.test(value)) return value
      const decoded = parsePublicId(value, profiles, localProfile)
      if (decoded.owner !== profile.id) throw forbidden()
      return decoded.id
    }
    if (query.has(key)) {
      const values = query.getAll(key)
      if (values.length !== 1) throw routeError('Conflicting pagination cursors')
      query.set(key, unwrap(values[0]))
    }
    for (const item of [params, body]) {
      if (isRecord(item) && Object.hasOwn(item, key)) item[key] = unwrap(item[key])
    }
  }
}

function waitFor(waiting, signal) {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    waiting.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function readResponse(response) {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > BODY_LIMIT) throw unavailable()
      chunks.push(value)
    }
    return size ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function requestBackend(url, token, options) {
  try {
    return await fetch(url, {
      ...options,
      headers: { 'X-Hermes-Session-Token': token, Accept: 'application/json', ...options.headers },
      redirect: 'error',
    })
  } catch {
    options.signal.throwIfAborted()
    throw unavailable()
  }
}

function scopedDevice(device, profile) {
  const access = device.workspaceAccess
  const configured = access && Object.hasOwn(access, profile.id) ? access[profile.id] : []
  const delegated = device.workspaceIds
  const workspaceIds = access === undefined ? delegated : configured.filter(id => delegated === undefined || delegated.includes(id))
  return { ...device, workspaceIds }
}

function relayHeaders(device, { skillRoute, pluginRoute } = {}) {
  const context = { id: device.id, approvals: device.approvals === true, modelManagement: device.modelManagement === true,
    ...(skillRoute && device.skillManagement === true ? { skillManagement: true } : {}),
    ...(pluginRoute && device.pluginManagement === true ? { pluginManagement: true } : {}),
    ...(device.workspaceIds === undefined ? {} : { workspaceIds: device.workspaceIds }) }
  return { 'X-Hermes-Relay-Context': Buffer.from(JSON.stringify(context)).toString('base64url') }
}

async function verifyBackend(profile, resolveCredential, signal, device, { modelWrite, skillWrite, skillRoute, pluginRoute } = {}) {
  signal.throwIfAborted()
  const separateReadOnly = device.approvals !== true && profile.readOnlyCredentialRef !== undefined
  const credentialRef = separateReadOnly ? profile.readOnlyCredentialRef : profile.credentialRef
  let token
  try {
    token = await waitFor(Promise.resolve().then(() => resolveCredential(credentialRef)), signal)
  } catch {
    signal.throwIfAborted()
    throw unavailable()
  }
  if (typeof token !== 'string' || !token) throw unavailable()
  async function statusFor(headers) {
    // A restart probe should establish a fresh HTTP connection, including when
    // a previous Host process left idle connections in the fetch pool.
    const response = await requestBackend(new URL('/api/status', profile.endpoint), token, { signal, headers: { Connection: 'close', ...headers } })
    if (!response.ok) {
      await response.body?.cancel()
      if (response.status === 401 || response.status === 403) throw forbidden()
      throw unavailable()
    }
    const status = await readResponse(response).catch(() => { signal.throwIfAborted(); throw unavailable() })
    if (status?.adapter_instance_id !== profile.instanceId || status?.dsh_profile !== profile.expectedDshProfile) {
      throw unavailable()
    }
    if (status.adapter_relay !== true) throw routeError('Profile backend does not authorize trusted relaying', 403, -32003)
    return status
  }
  if (separateReadOnly && (await statusFor()).adapter_approvals !== false) {
    throw routeError('Profile backend requires a verified read-only credential', 403, -32003)
  }
  const headers = relayHeaders(device, { skillRoute, pluginRoute })
  const status = await statusFor(headers)
  if (typeof status.adapter_approvals !== 'boolean' || typeof status.adapter_model_management !== 'boolean'
    || (device.approvals !== true && status.adapter_approvals !== false)
    || (device.modelManagement !== true && status.adapter_model_management !== false)
    || ((!skillRoute || device.skillManagement !== true) && status.adapter_skill_management === true)
    || ((!pluginRoute || device.pluginManagement !== true) && status.adapter_plugin_management === true)) throw forbidden()
  if (modelWrite && status.adapter_model_management !== true) {
    throw routeError('Profile backend has not authorized model management', 403, -32003)
  }
  if (skillWrite && status.adapter_skill_management !== true) {
    throw routeError('Profile backend has not authorized skill management', 403, -32003)
  }
  return { token, headers, approvals: status.adapter_approvals === true,
    modelManagement: status.adapter_model_management === true, pluginManagement: status.adapter_plugin_management === true }
}

function makeSocket({ profile, connection, device, signal, resolveCredential, logger, pluginRoute }) {
  const stopping = new AbortController()
  const lifetime = AbortSignal.any([stopping.signal, signal, connection.signal])
  const subscriptions = new Map()
  const gates = new Set()
  let held = []
  let heldBytes = 0
  let transport
  let retry
  let backoff = 100
  let requestId = 0

  function sendEvent(event, peer) {
    if (lifetime.aborted || peer.controller.signal.aborted || (!peer.approvals && interaction(event.type))) return
    if (Number.isSafeInteger(event.seq) && subscriptions.get(event.session_id)?.snapshotRequired) return
    try { connection.emit(translateRemote(event, profile, peer.approvals)) } catch {
      logger?.warn?.('Hermes profile event delivery failed', profile.id)
      stop()
    }
  }

  function blocked(event, peer) {
    const id = event.session_id
    const subscription = subscriptions.get(id)
    const newStream = !subscription || (event.replay_epoch !== undefined && event.replay_epoch !== subscription.epoch)
    return typeof id === 'string' && [...gates].some(gate => gate.peer === peer &&
      (gate.ids.has(id) || (gate.unknown && newStream)))
  }

  function flush() {
    const remaining = []
    heldBytes = 0
    for (const item of held) {
      if (blocked(item.event, item.peer)) {
        remaining.push(item)
        heldBytes += item.bytes
      } else sendEvent(item.event, item.peer)
    }
    held = remaining
  }

  function acceptEvent(event, peer, bytes) {
    if (event.type === 'gateway.ready' || (!peer.approvals && interaction(event.type))) return
    if (!blocked(event, peer)) return sendEvent(event, peer)
    if (heldBytes + bytes > BODY_LIMIT) {
      closeTransport(peer)
      return
    }
    held.push({ event, peer, bytes })
    heldBytes += bytes
  }

  function beginGate(peer, sessionId) {
    const gate = { peer, ids: new Set(sessionId ? [sessionId] : []), unknown: !sessionId }
    gate.released = new Promise(resolve => { gate.release = resolve })
    gates.add(gate)
    return gate
  }

  function finishGate(gate, afterReply, sessionId) {
    if (sessionId) {
      gate.ids.add(sessionId)
      gate.unknown = false
      flush()
    }
    const release = () => { gates.delete(gate); flush(); gate.release() }
    if (afterReply) Promise.resolve(afterReply).then(release, release)
    else release()
  }

  function closeTransport(peer) {
    if (peer.controller.signal.aborted) return
    peer.controller.abort(unavailable())
    if ([WebSocket.OPEN, WebSocket.CONNECTING].includes(peer.socket?.readyState)) peer.socket.terminate()
    peer.pending.clear()
    held = held.filter(item => item.peer !== peer)
    heldBytes = held.reduce((total, item) => total + item.bytes, 0)
    if (transport === peer) {
      transport = undefined
      scheduleReconnect()
    }
  }

  function stop() {
    if (stopping.signal.aborted) return
    stopping.abort(unavailable())
    if (transport) closeTransport(transport)
    subscriptions.clear()
    gates.clear()
    held = []
    heldBytes = 0
  }
  lifetime.addEventListener('abort', stop, { once: true })

  function scheduleReconnect() {
    if (retry || transport || lifetime.aborted || !subscriptions.size) return
    const interval = backoff
    backoff = Math.min(backoff * 2, 5000)
    retry = delay(interval, undefined, { signal: lifetime, ref: false }).then(() => {
      retry = undefined
      if (!transport && subscriptions.size && !lifetime.aborted) return openTransport().ready
    }).catch(() => {})
  }

  async function request(peer, method, params, requestSignal) {
    const operation = AbortSignal.any([lifetime, peer.controller.signal, requestSignal])
    operation.throwIfAborted()
    const id = ++requestId
    const reply = new Promise((resolve, reject) => {
      peer.pending.set(id, resolve)
      peer.socket.send(JSON.stringify({ jsonrpc: '2.0', method, id, params }), error => {
        if (error) reject(unavailable())
      })
    })
    try {
      const result = await waitFor(reply, operation)
      if (result.error) {
        if (result.error.code === -32601) return undefined
        if (result.error.code === -32003) throw forbidden()
        const code = Number.isSafeInteger(result.error.code) ? result.error.code : -32053
        const error = routeError('Profile backend rejected the request', 502, code)
        const reason = result.error.data?.reason
        if (SESSION_CONFLICT_REASONS.has(reason)) error.rpcReason = reason
        throw error
      }
      return result.result
    } finally {
      peer.pending.delete(id)
    }
  }

  async function restore(peer) {
    for (const [sessionId, subscription] of subscriptions) {
      // A socket can disappear while the original attach reply is being enqueued.
      // Drain its gate before announcing a new replay epoch for that session.
      const previous = [...gates].filter(gate => gate.ids.has(sessionId))
      if (previous.length) await waitFor(Promise.all(previous.map(gate => gate.released)),
        AbortSignal.any([lifetime, peer.controller.signal]))
      const gate = beginGate(peer, sessionId)
      try {
        const snapshot = await request(peer, 'session.resume', {
          profile: profile.upstreamProfile, session_id: sessionId, defer_history: true, omit_messages: true,
        }, AbortSignal.timeout(TIMEOUT))
        peer.controller.signal.throwIfAborted()
        if (typeof snapshot?.session_id !== 'string') throw unavailable()
        subscription.upstreamId = snapshot.subscription_id
        subscription.epoch = snapshot.replay_epoch
        subscription.snapshotRequired = true
      } catch (error) {
        // A failed internal resume never established a downstream snapshot. Its
        // partial events have no valid cursor for the phone to apply.
        held = held.filter(item => item.peer !== peer || item.event.session_id !== sessionId)
        if (peer.controller.signal.aborted || lifetime.aborted) throw error
        if (!error?.rpcCode || error.status === 503) {
          closeTransport(peer)
          throw error
        }
        // A rejected resume may mean that the session was removed or access revoked.
        subscriptions.delete(sessionId)
      } finally {
        if (!peer.controller.signal.aborted && !lifetime.aborted) {
          // The APK handles this event by requesting a replay, then requesting a snapshot
          // when its old cursor cannot be replayed. The notice has no sequence of its own.
          sendEvent({ type: 'session.replay_gap', session_id: sessionId, payload: { snapshot_required: true } }, peer)
        }
        finishGate(gate, undefined, sessionId)
      }
    }
  }

  function openTransport() {
    const peer = { controller: new AbortController(), pending: new Map() }
    transport = peer
    peer.ready = (async () => {
      const opening = AbortSignal.any([lifetime, peer.controller.signal, AbortSignal.timeout(TIMEOUT)])
      const authorization = await verifyBackend(profile, resolveCredential, opening, device, { pluginRoute })
      peer.approvals = authorization.approvals
      peer.modelManagement = authorization.modelManagement
      peer.pluginManagement = authorization.pluginManagement
      opening.throwIfAborted()
      const url = new URL('/api/ws', profile.endpoint)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      const starting = new Promise((resolve, reject) => {
        peer.socket = new WebSocket(url, { maxPayload: BODY_LIMIT, handshakeTimeout: TIMEOUT,
          headers: { 'X-Hermes-Session-Token': authorization.token, ...authorization.headers } })
        peer.socket.on('error', () => { reject(unavailable()); closeTransport(peer) })
        peer.socket.once('close', () => { reject(unavailable()); closeTransport(peer) })
        let initialized = false
        peer.socket.on('message', (data, binary) => {
          let frame
          try {
            if (binary) throw unavailable()
            frame = JSON.parse(data.toString())
            if (!isRecord(frame) || frame.jsonrpc !== '2.0') throw unavailable()
          } catch {
            closeTransport(peer)
            return
          }
          if (!initialized) {
            const ready = frame.params?.payload
            if (frame.method !== 'event' || frame.params?.type !== 'gateway.ready' || ready?.adapter_relay !== true
              || ready.adapter_instance_id !== profile.instanceId || ready.dsh_profile !== profile.expectedDshProfile
              || ready.adapter_approvals !== peer.approvals || ready.adapter_model_management !== peer.modelManagement
              || (ready.adapter_plugin_management === true) !== peer.pluginManagement) {
              closeTransport(peer)
              return
            }
            initialized = true
            resolve()
            return
          }
          if (frame.method === 'event' && isRecord(frame.params) && typeof frame.params.type === 'string') {
            acceptEvent(frame.params, peer, data.length)
          } else if (Number.isSafeInteger(frame.id)) {
            peer.pending.get(frame.id)?.(frame)
          }
        })
      })
      await waitFor(starting, opening)
      await restore(peer)
      peer.controller.signal.throwIfAborted()
      backoff = 100
    })().catch(error => {
      closeTransport(peer)
      if (error?.status === 403) throw error
      throw unavailable()
    })
    peer.ready.catch(() => {})
    return peer
  }

  async function rpc(method, params, requestSignal, afterReply) {
    const pluginWrite = isPluginWrite(method, params)
    const waiting = AbortSignal.any([lifetime, requestSignal, AbortSignal.timeout(pluginWrite ? PLUGIN_CHANGE_TIMEOUT : TIMEOUT)])
    if (!transport && retry) await waitFor(retry, waiting)
    waiting.throwIfAborted()
    const peer = transport ?? openTransport()
    await waitFor(peer.ready, waiting)
    if (pluginWrite && !peer.pluginManagement) throw routeError('Profile backend has not authorized plugin management', 403, -32003)
    const gate = SESSION_ATTACH_METHODS.includes(method) ? beginGate(peer, params.session_id) : undefined
    let attached
    try {
      const subscription = subscriptions.get(params.session_id)
      let outgoing = params
      if (method === 'session.detach' && subscription && params.subscription_id === subscription.clientId && subscription.upstreamId) {
        outgoing = { ...params, subscription_id: subscription.upstreamId }
      }
      let result = await request(peer, method, outgoing, waiting)
      if (gate && typeof result?.session_id === 'string') {
        attached = result.session_id
        subscriptions.set(attached, { clientId: result.subscription_id, upstreamId: result.subscription_id, epoch: result.replay_epoch })
        if (peer.controller.signal.aborted) scheduleReconnect()
      }
      if (method === 'session.detach' && result?.detached && (!params.subscription_id || params.subscription_id === subscription?.clientId)) {
        subscriptions.delete(params.session_id)
      }
      if (method === 'session.events.since' && subscription?.snapshotRequired && isRecord(result)) {
        result = { ...result, events: [], count: 0, truncated: true, snapshot_required: true }
      }
      return { result, approvals: peer.approvals }
    } finally {
      if (gate) finishGate(gate, afterReply, attached)
    }
  }
  return { rpc, stop, signal: lifetime }
}

export function createProfileRouter({ profiles: entries, defaultProfile, local, resolveCredential = () => undefined, logger }) {
  const { profiles, localProfile } = normalizeProfiles(entries, defaultProfile, local)
  const devices = new Map()
  const sockets = new Map()
  const lifetime = new AbortController()
  let closing

  function allows(device, id) {
    return profiles.has(id) && (!device.profiles || device.profiles.includes(id))
  }

  function selected(device) {
    const saved = devices.get(device.id)
    if (saved && allows(device, saved)) return saved
    if (allows(device, defaultProfile)) return defaultProfile
    return [...profiles.keys()].find(id => allows(device, id))
  }

  function ensureOpen() {
    if (lifetime.signal.aborted) throw unavailable()
  }

  async function http(args) {
    ensureOpen()
    const { device, method, path } = args
    const signal = AbortSignal.any([lifetime.signal, args.signal ?? lifetime.signal])
    const active = selected(device)
    if (method === 'GET' && path === '/api/profiles') {
      const visible = [...profiles.values()].filter(profile => allows(device, profile.id))
      const status = await Promise.all(visible.map(async profile => {
        if (profile.backend === 'local') return true
        try {
          await verifyBackend(profile, resolveCredential, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]), scopedDevice(device, profile))
          return true
        } catch { return false }
      }))
      signal.throwIfAborted()
      return { profiles: visible.map((profile, i) => summary(profile, profile.id === defaultProfile, status[i],
        profile.backend === 'local' ? local.modelSummary?.() : undefined)) }
    }
    if (path === '/api/profiles/active') {
      if (method === 'GET') {
        if (!active) throw forbidden()
        return { active, current: active }
      }
      if (method === 'POST') {
        const name = args.body?.name
        if (!validId(name)) throw routeError('A profile name is required')
        if (!allows(device, name)) throw forbidden()
        devices.set(device.id, name)
        return { active: name, ok: true }
      }
      return undefined
    }
    const { profile, query, body, path: outgoingPath, sessionPath, schedulePath, scheduleRead } = selectRouting(args, profiles, localProfile, active)
    if (!allows(device, profile.id)) throw forbidden()
    if (outgoingPath === '/api/env/reveal' && method === 'POST') throw forbidden()
    const modelWrite = method !== 'GET' && MODEL_WRITES.has(outgoingPath)
    const skillRoute = SKILL_HTTP.get(outgoingPath)?.has(method)
    const pluginRoute = method === 'GET' && PLUGIN_HTTP.has(outgoingPath)
    const skillWrite = skillRoute && method !== 'GET' && SKILL_WRITES.has(outgoingPath)
    if (modelWrite && device.modelManagement !== true) throw forbidden()
    if (skillWrite && device.skillManagement !== true) {
      const message = 'This device cannot manage DSH skills'
      throw Object.assign(routeError(message, 403, -32003), { httpDetail: message })
    }
    unwrapCursors(profile, profiles, localProfile, query, undefined, body)
    const isDefaultProfile = profile.id === defaultProfile
    const scoped = scopedDevice(device, profile)
    if (profile.backend === 'local') return local.http({ ...args, device: scoped, profile: profile.id, isDefaultProfile, query, body, path: outgoingPath, signal })
    const archiveWrite = method === 'PATCH' && sessionPath && !sessionPath[3] && isRecord(body) && Object.hasOwn(body, 'archived')
    if (!(skillRoute || pluginRoute || REMOTE_HTTP.get(path)?.has(method) || ((sessionPath || schedulePath) && method === 'GET') || archiveWrite)) return undefined
    const operation = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)])
    const authorization = await verifyBackend(profile, resolveCredential, operation, scoped, { modelWrite, skillWrite, skillRoute, pluginRoute })
    const url = new URL(outgoingPath, profile.endpoint)
    query.set('profile', profile.upstreamProfile)
    url.search = query.toString()
    const requestBody = isRecord(body) ? { ...body, profile: profile.upstreamProfile } : body
    const hasBody = requestBody !== undefined && method !== 'GET'
    const response = await requestBackend(url, authorization.token, {
      method, signal: operation, headers: { ...authorization.headers, ...(hasBody && { 'Content-Type': 'application/json' }),
        ...(pluginRoute && args.acceptLanguage && { 'Accept-Language': args.acceptLanguage }) },
      ...(hasBody && { body: JSON.stringify(requestBody) }),
    })
    if (!response.ok) {
      if (skillRoute && response.status >= 400 && response.status < 500 && response.status !== 401) {
        const data = await readResponse(response).catch(() => { operation.throwIfAborted() })
        const detail = data?.detail
        const message = typeof detail === 'string' && detail.length <= 512 ? detail : 'Profile backend rejected the skill request'
        throw Object.assign(routeError(message, response.status), { httpDetail: message })
      }
      if (archiveWrite && response.status === 409) {
        const data = await readResponse(response).catch(() => { operation.throwIfAborted() })
        const detail = data?.detail ?? data?.error
        if (['revision_conflict', 'stale_generation', 'session_busy'].includes(detail)) {
          throw Object.assign(routeError(detail, 409), { httpDetail: detail })
        }
        throw routeError('Profile backend rejected the request', 409)
      }
      await response.body?.cancel()
      if (response.status === 404) return undefined
      if (response.status === 401 || response.status === 403) throw forbidden()
      if (response.status >= 500) throw unavailable()
      throw routeError('Profile backend rejected the request', response.status)
    }
    const data = await readResponse(response).catch(() => { signal.throwIfAborted(); throw unavailable() })
    if (scheduleRead) {
      const scopeTask = task => ({ ...task, id: publicId(profile, task.id), profile: profile.id, profile_name: profile.id,
        hermes_home: `/profiles/${profile.id}`, is_default_profile: isDefaultProfile })
      return Array.isArray(data) ? data.map(scopeTask) : scopeTask(data)
    }
    return translateRemote(data, profile, authorization.approvals, sessionPath ? 'session' : undefined)
  }

  function remoteRpc(profile, connection, device, method, params, signal, afterReply) {
    if (!connection?.signal || !connection.id || typeof connection.emit !== 'function') throw unavailable()
    let connections = sockets.get(connection)
    if (!connections) {
      connections = new Map()
      sockets.set(connection, connections)
      connection.signal.addEventListener('abort', () => sockets.delete(connection), { once: true })
    }
    const pluginRoute = PLUGIN_RPC.has(method) && device.pluginManagement === true
    // Keep plugin writes off the regular session transport and its reconnect path.
    const socketId = pluginRoute ? `${profile.id}:plugins` : profile.id
    const key = relayHeaders(device, { pluginRoute })['X-Hermes-Relay-Context']
    let socket = connections.get(socketId)
    if (!socket || socket.key !== key || socket.signal.aborted) {
      socket?.stop()
      socket = { ...makeSocket({ profile, connection, device, signal: lifetime.signal, resolveCredential, logger, pluginRoute }), key }
      connections.set(socketId, socket)
    }
    return socket.rpc(method, { ...params, profile: profile.upstreamProfile }, signal, afterReply)
  }

  async function profileRowWithSession(profile, connection, device, signal) {
    const result = row(profile, profile.id === defaultProfile)
    let session
    try {
      const scoped = scopedDevice(device, profile)
      if (profile.backend === 'local') {
        const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)])
        session = await waitFor(Promise.resolve().then(() => local.canonicalSession?.({ profile: profile.id, device: scoped, signal: lookupSignal, connection })), lookupSignal)
      } else {
        const { result: upstream } = await remoteRpc(profile, connection, scoped, 'profiles.list', { include_sessions: true }, signal)
        const upstreamRow = upstream?.profiles?.find(item => item?.name === profile.upstreamProfile)
        if (!upstreamRow || upstreamRow.available === false) throw unavailable()
        session = upstreamRow.canonical_session
      }
    } catch {
      signal.throwIfAborted()
      return { ...result, available: false }
    }
    if (typeof session?.id === 'string' && session.id && typeof session.resolved_id === 'string' && session.resolved_id) {
      result.canonical_session = profile.backend === 'local' ? { id: session.id, resolved_id: session.resolved_id }
        : { id: publicId(profile, session.id), resolved_id: publicId(profile, session.resolved_id) }
    }
    return result
  }

  async function rpc(args) {
    ensureOpen()
    const { device, method, connection, afterReply } = args
    const signal = AbortSignal.any([lifetime.signal, args.signal ?? lifetime.signal, connection?.signal ?? lifetime.signal])
    signal.throwIfAborted()
    if (method === 'profiles.list') {
      const requested = args.params?.profile
      if (requested != null && !allows(device, requested)) throw forbidden()
      const visible = [...profiles.values()].filter(profile => allows(device, profile.id) && (!requested || profile.id === requested))
      const rows = args.params?.include_sessions === true
        ? await Promise.all(visible.map(profile => profileRowWithSession(profile, connection, device, signal)))
        : visible.map(profile => row(profile, profile.id === defaultProfile))
      signal.throwIfAborted()
      return { profiles: rows }
    }
    if (method === 'session.mutate' && !['compress', 'model', 'branch'].includes(args.params?.operation)) return undefined
    if (method === 'config.get' && args.params?.key !== 'reasoning') return undefined
    if (method === 'config.set' && !['model', 'reasoning'].includes(args.params?.key)) return undefined
    if ((interaction(method) || method === 'session.mutate' || method === 'config.set') && device.approvals !== true) throw forbidden()
    if (isPluginWrite(method, args.params) && device.pluginManagement !== true) {
      throw routeError('This device cannot manage DSH plugins', 403, -32003)
    }
    const { profile, params, query } = selectRouting(args, profiles, localProfile, selected(device))
    if (!allows(device, profile.id)) throw forbidden()
    unwrapCursors(profile, profiles, localProfile, query, params)
    const scoped = scopedDevice(device, profile)
    if (profile.backend === 'local') return local.rpc({ ...args, device: scoped, profile: profile.id, params, signal })
    if (!REMOTE_RPC.has(method)) return undefined
    const { result, approvals } = await remoteRpc(profile, connection, scoped, method, params, signal, afterReply)
    return translateRemote(result, profile, approvals)
  }

  function close() {
    if (!closing) {
      lifetime.abort()
      sockets.clear()
      devices.clear()
      closing = Promise.resolve().then(() => local?.close?.())
    }
    return closing
  }

  return { http, rpc, close }
}
