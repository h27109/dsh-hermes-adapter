import { createHash, randomUUID } from 'node:crypto'
import { createServer, STATUS_CODES } from 'node:http'
import { isIP } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { isForwardedDeviceId } from './devices.mjs'

const BODY_LIMIT = 1024 * 1024
const FRAME_LIMIT = 1024 * 1024
const SEND_LIMIT = 8 * 1024 * 1024
const MAX_INFLIGHT_RPC = 32
const HTTP_TOKEN_HEADER = 'x-hermes-session-token'
const RELAY_CONTEXT_HEADER = 'x-hermes-relay-context'
const RELAY_HEADER_LIMIT = 8192
const RELAY_DEVICE_ID_LIMIT = 1024
const RELAY_WORKSPACE_LIMIT = 128
const RELAY_WORKSPACE_ID_LIMIT = 256
const RELAY_CONTEXT_KEYS = new Set(['id', 'approvals', 'modelManagement', 'workspaceIds'])
const ORIGIN_BASE = 'http://hermes.invalid'
const SKIN = { name: 'default' }
const PUBLIC_STATUS = { status: 'ok', hermes_dsh_adapter: true }

// The authenticated APK status panel requires the StatusResponse fields even
// when the adapter has no Hermes metrics, platform connectors, or updater.
const APK_STATUS = {
  active_agents: 0,
  active_sessions: 0,
  auth_flows: [],
  auth_providers: [],
  auth_required: true,
  can_update_hermes: false,
  components: {
    dashboard: { last_error_at: null, recent_unhandled_errors: 0, selftest: 'unknown', status: 'ok' },
    gateway: { state: 'running', status: 'ok' },
    platforms: { configured: 0, connected: 0, status: 'ok' },
    storage: { status: 'ok' },
  },
  config_version: 0,
  disk: { pressure: 'unknown' },
  gateway_busy: false,
  gateway_drainable: false,
  gateway_exit_reason: null,
  gateway_heartbeat_stale_s: null,
  gateway_mode: 'single',
  gateway_platforms: {},
  gateway_running: true,
  gateway_shared_with: null,
  gateway_state: 'running',
  gateway_updated_at: null,
  latest_config_version: 0,
  memory: { pressure: 'unknown' },
  multiplex_standalone_reason: null,
  nous_session_valid: 'unknown',
  overall: 'ok',
  parked_profiles: [],
  release_date: '',
  restart_drain_timeout: 0,
  version: 'DSH Hermes adapter',
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status })
}

function requestUrl(request) {
  const target = request.url
  if (!target?.startsWith('/') || target.startsWith('//') || target.includes('\\')) {
    throw httpError(400, 'Invalid request target')
  }
  const url = new URL(target, ORIGIN_BASE)
  if (url.origin !== ORIGIN_BASE || url.hash) throw httpError(400, 'Invalid request target')
  return url
}

function publicOrigin(value) {
  if (value === undefined) return undefined
  if (!URL.canParse(value)) throw new TypeError('publicUrl must be an HTTP or HTTPS URL')
  const parsed = new URL(value)
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new TypeError('publicUrl must be an HTTP or HTTPS URL')
  }
  return parsed.origin
}

function matchesOrigin(request, address, proxyOrigin) {
  const origin = request.headers.origin
  if (origin === undefined) return true
  if (typeof origin !== 'string' || typeof request.headers.host !== 'string') return false
  const parsed = URL.parse(origin)
  if (!parsed || parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) return false

  const host = request.headers.host.toLowerCase()
  const bound = address.family === 'IPv6' ? `[${address.address}]` : address.address
  const localAuthorities = new Set([`${bound}:${address.port}`, `localhost:${address.port}`])
  if (proxyOrigin === origin) return host === parsed.host || localAuthorities.has(host)
  return parsed.protocol === 'http:' && parsed.host === host && localAuthorities.has(host)
}

function requestToken(request, url, upgrade) {
  // Native HTTP uses a header; its token-mode WebSocket uses the URL query.
  const header = request.headers[HTTP_TOKEN_HEADER]
  const queryTokens = upgrade ? url.searchParams.getAll('token') : []
  const token = upgrade ? (queryTokens[0] ?? header) : header
  if (token === undefined) return undefined
  if (queryTokens.length > 1 || (header !== undefined && token !== header) ||
      typeof token !== 'string' || token.length === 0 || token.length > 4096 || /[\s,]/u.test(token)) {
    throw httpError(401, 'Unauthorized')
  }
  return token
}

function readJson(request, signal) {
  const contentLength = Number(request.headers['content-length'] ?? 0)
  if (contentLength > BODY_LIMIT) throw httpError(413, 'Request body too large')
  return new Promise((resolve, reject) => {
    const chunks = []
    let received = 0
    const abort = () => finish(reject, signal.reason)
    const fail = (error) => finish(reject, error)
    const append = (chunk) => {
      received += chunk.length
      if (received > BODY_LIMIT) {
        request.pause()
        fail(httpError(413, 'Request body too large'))
        return
      }
      chunks.push(chunk)
    }
    const parse = () => {
      if (received === 0) return finish(resolve, undefined)
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, received))
        finish(resolve, JSON.parse(text))
      } catch {
        fail(httpError(400, 'Invalid JSON request body'))
      }
    }
    function finish(settle, value) {
      request.off('data', append)
      request.off('end', parse)
      request.off('error', fail)
      signal.removeEventListener('abort', abort)
      settle(value)
    }
    if (signal.aborted) return abort()
    if (request.readableEnded) return parse()
    signal.addEventListener('abort', abort, { once: true })
    request.on('data', append)
    request.once('end', parse)
    request.once('error', fail)
  })
}

function sendJson(response, status, body) {
  if (response.destroyed || response.writableEnded) return
  const serialized = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(serialized),
    ...(status >= 400 ? { Connection: 'close' } : {}),
  })
  response.end(serialized)
}

function rejectUpgrade(socket, status) {
  if (socket.destroyed) return
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validRelayId(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/u.test(value)
}

function readRelayContext(header) {
  const invalid = () => httpError(400, 'Invalid relay context')
  if (typeof header !== 'string' || header.length > RELAY_HEADER_LIMIT || !/^[A-Za-z0-9_-]+$/u.test(header)) {
    throw invalid()
  }
  const bytes = Buffer.from(header, 'base64url')
  if (bytes.toString('base64url') !== header) throw invalid()
  let context
  try {
    context = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw invalid()
  }
  if (!object(context) || Object.keys(context).some(key => !RELAY_CONTEXT_KEYS.has(key))) throw invalid()
  const { id, approvals, modelManagement, workspaceIds } = context
  if (!validRelayId(id, RELAY_DEVICE_ID_LIMIT) || typeof approvals !== 'boolean' || typeof modelManagement !== 'boolean') {
    throw invalid()
  }
  if (workspaceIds !== undefined && (!Array.isArray(workspaceIds) || workspaceIds.length > RELAY_WORKSPACE_LIMIT ||
      workspaceIds.some(workspaceId => !validRelayId(workspaceId, RELAY_WORKSPACE_ID_LIMIT)))) {
    throw invalid()
  }
  return context
}

function effectiveDevice(request, authenticatedDevice) {
  const header = request.headers[RELAY_CONTEXT_HEADER]
  if (header === undefined) return authenticatedDevice
  if (!authenticatedDevice) throw httpError(401, 'Unauthorized')
  if (authenticatedDevice.relay !== true) throw httpError(403, 'Relay context is not allowed')
  const context = readRelayContext(header)
  // The configured credential ID and forwarded ID together define the relay identity.
  const scope = createHash('sha256').update(JSON.stringify([authenticatedDevice.id, context.id])).digest('hex')
  const device = {
    ...authenticatedDevice,
    id: `relay:${scope}`,
    approvals: authenticatedDevice.approvals === true && context.approvals,
    modelManagement: authenticatedDevice.modelManagement === true && context.modelManagement,
  }
  if (context.workspaceIds !== undefined) {
    // The router also applies the authenticated credential's per-profile workspaceAccess.
    const allowed = authenticatedDevice.workspaceIds
    device.workspaceIds = allowed === undefined ? context.workspaceIds : context.workspaceIds.filter(id => allowed.includes(id))
  }
  return device
}

function adapterPermissions(device) {
  return {
    adapter_approvals: device.approvals === true,
    adapter_model_management: device.modelManagement === true,
    ...(device.relay === true ? { adapter_relay: true } : {}),
  }
}

function validRpcId(value) {
  return value === null || typeof value === 'string' || Number.isFinite(value)
}

export async function startHermesServer({
  host = '127.0.0.1', port = 9132, authenticate, router, logger,
  publicUrl, instanceId, dshProfile, adapterVersion,
}) {
  if (host !== 'localhost' && host !== '::1' && !(isIP(host) === 4 && host.startsWith('127.'))) {
    throw new TypeError('Hermes server must bind a loopback address')
  }
  if (typeof authenticate !== 'function' || typeof router?.http !== 'function' || typeof router?.rpc !== 'function') {
    throw new TypeError('Hermes server requires an authenticator and both router methods')
  }

  const proxyOrigin = publicOrigin(publicUrl)
  const listenHost = host === 'localhost' ? '127.0.0.1' : host
  const replayEpoch = randomUUID()
  const authorityEpoch = Date.now()
  const metadata = {
    ...(instanceId === undefined ? {} : { adapter_instance_id: instanceId }),
    ...(dshProfile === undefined ? {} : { dsh_profile: dshProfile }),
    ...(adapterVersion === undefined ? {} : { adapter_version: adapterVersion }),
  }
  const sockets = new Set()
  const active = new Map()
  const disconnectedAt = new Map()
  const credentialCutoffs = new Map()
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: FRAME_LIMIT, perMessageDeflate: false })
  let revision = 0
  let closing

  // Log fixed diagnostics only. Router errors and request URLs can contain credentials.
  const warn = (message) => logger?.warn?.(message)

  async function authenticateRequest(request, url, upgrade = false) {
    const token = requestToken(request, url, upgrade)
    if (token === undefined) return undefined
    const since = revision
    const device = await authenticate(token)
    if (typeof device?.id !== 'string' || !device.id || isForwardedDeviceId(device.id)) {
      throw httpError(401, 'Unauthorized')
    }
    return { device, since, generation: device.generation ?? 0 }
  }

  // Recheck after awaiting authentication, in the same turn that accepts the request.
  function verifyCurrent({ device: { id }, since, generation }) {
    if ((disconnectedAt.get(id) ?? 0) > since || generation < (credentialCutoffs.get(id) ?? 0)) {
      throw httpError(401, 'Unauthorized')
    }
  }

  function track({ device: { id }, generation }, stop) {
    const clients = active.get(id) ?? new Set()
    const client = { generation, stop }
    active.set(id, clients)
    clients.add(client)
    return () => {
      clients.delete(client)
      if (clients.size === 0 && active.get(id) === clients) active.delete(id)
    }
  }

  async function http(request, response) {
    const controller = new AbortController()
    const { signal } = controller
    const end = () => controller.abort()
    request.once('error', end)
    response.once('close', end)
    let untrack
    try {
      if (!matchesOrigin(request, server.address(), proxyOrigin)) throw httpError(403, 'Origin not allowed')
      const url = requestUrl(request)
      const method = request.method
      const path = url.pathname
      const authentication = await authenticateRequest(request, url)
      if (signal.aborted || closing) return
      if (authentication) verifyCurrent(authentication)
      const device = effectiveDevice(request, authentication?.device)
      // The APK probes status and auth providers before entering token-mode setup.
      if (method === 'GET' && path === '/api/status') {
        const status = device ? {
          ...APK_STATUS, ...PUBLIC_STATUS, ...metadata, profiles: device.profiles ?? [], ...adapterPermissions(device),
        } : PUBLIC_STATUS
        return sendJson(response, 200, status)
      }
      if (method === 'GET' && path === '/api/auth/providers') return sendJson(response, 200, { providers: [] })
      if (!device) throw httpError(401, 'Unauthorized')
      untrack = track(authentication, () => {
        end()
        response.destroy()
      })
      const body = await readJson(request, signal)
      if (signal.aborted) return
      const query = url.searchParams
      query.delete('token')
      query.delete('ticket')
      const result = await router.http({ device, method, path, query, body, signal })
      if (result === undefined) throw httpError(404, 'Not found')
      if (!signal.aborted) sendJson(response, 200, result)
    } catch (error) {
      if (signal.aborted || closing) return
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500
      if (status >= 500) warn('Hermes HTTP request failed')
      const fallback = STATUS_CODES[status] ?? 'Request failed'
      const message = status < 500 && typeof error?.message === 'string' ? error.message : fallback
      sendJson(response, status, { error: message })
    } finally {
      untrack?.()
      request.off('error', end)
    }
  }

  function openWs(socket, authentication, device) {
    const controller = new AbortController()
    const { signal } = controller
    const pendingReplies = new Set()
    const end = () => controller.abort()
    signal.addEventListener('abort', () => {
      for (const settle of pendingReplies) settle()
      pendingReplies.clear()
    }, { once: true })
    const untrack = track(authentication, () => {
      end()
      socket.close(1008, 'Device disconnected')
    })
    socket.once('close', () => {
      end()
      untrack()
    })
    socket.on('error', end)

    function send(frame, onSent) {
      if (signal.aborted || socket.readyState !== WebSocket.OPEN) return false
      const text = JSON.stringify(frame)
      if (socket.bufferedAmount + Buffer.byteLength(text) > SEND_LIMIT) {
        end()
        socket.close(1009, 'Output limit exceeded')
        return false
      }
      socket.send(text, (error) => {
        if (error) {
          end()
          socket.terminate()
        }
        onSent?.()
      })
      return true
    }

    const connection = {
      id: randomUUID(), signal, replayEpoch,
      emit(event) { send({ jsonrpc: '2.0', method: 'event', params: event }) },
    }
    const reply = (id, result, onSent) => send({ jsonrpc: '2.0', id, result }, onSent)
    const fail = (id, code, message, onSent) => send({ jsonrpc: '2.0', id, error: { code, message } }, onSent)

    async function invoke(method, params, afterReply) {
      if (method === 'ping' || method === 'gateway.ping') return { pong: true }
      if (method === 'client.capabilities') return { server_requests: [] }
      const result = await router.rpc({ device, method, params, signal, connection, afterReply })
      if (result !== undefined || method !== 'runtime.describe') return result
      return {
        instance_id: instanceId ?? replayEpoch,
        profile_id: device.profiles?.[0] ?? 'default',
        authority_epoch: authorityEpoch,
        capabilities: [],
        session_create: { sources: ['gui'], parameters: ['cwd', 'title', 'request_id'] },
        skin: SKIN,
      }
    }

    let inflight = 0
    socket.on('message', async (data, binary) => {
      if (signal.aborted) return
      if (binary) {
        end()
        socket.close(1003, 'JSON text frames required')
        return
      }
      let request
      try {
        request = JSON.parse(data.toString())
      } catch {
        return fail(null, -32700, 'Parse error')
      }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          request.method.length === 0 || (Object.hasOwn(request, 'id') && !validRpcId(request.id))) {
        return fail(null, -32600, 'Invalid Request')
      }
      const { id, method, params = {} } = request
      if (!object(params)) {
        if (id !== undefined) fail(id, -32602, 'Invalid params')
        return
      }
      if (inflight >= MAX_INFLIGHT_RPC) {
        if (id !== undefined) fail(id, -32000, 'Too many requests')
        return
      }
      inflight++
      const { promise: afterReply, resolve: settleReply } = Promise.withResolvers()
      pendingReplies.add(settleReply)
      try {
        const result = await invoke(method, params, afterReply)
        if (id === undefined) return
        const sent = result === undefined
          ? fail(id, -32601, 'Method not found', settleReply)
          : reply(id, result, settleReply)
        if (sent) await afterReply
      } catch (error) {
        if (signal.aborted || id === undefined) return
        const code = Number.isInteger(error?.rpcCode) ? error.rpcCode : -32603
        if (code === -32603) warn('Hermes RPC request failed')
        const message = code !== -32603 && typeof error?.message === 'string' ? error.message : 'Internal error'
        if (fail(id, code, message, settleReply)) await afterReply
      } finally {
        pendingReplies.delete(settleReply)
        settleReply()
        inflight--
      }
    })

    connection.emit({ type: 'gateway.ready', payload: {
      skin: SKIN, change_events: true, replay_epoch: replayEpoch, heartbeat: true,
      session_authority: true, ...metadata,
      ...(device.relay === true ? adapterPermissions(device) : {}),
    } })
  }

  async function upgrade(request, socket, head) {
    // Bound the wait for asynchronous credential lookup before the socket is owned by ws.
    const timer = setTimeout(() => socket.destroy(), 10000)
    timer.unref()
    const onError = () => socket.destroy()
    socket.on('error', onError)
    try {
      if (!matchesOrigin(request, server.address(), proxyOrigin)) return rejectUpgrade(socket, 403)
      const url = requestUrl(request)
      if (url.pathname !== '/api/ws') return rejectUpgrade(socket, 404)
      const authentication = await authenticateRequest(request, url, true)
      if (socket.destroyed || closing) return
      if (!authentication) return rejectUpgrade(socket, 401)
      verifyCurrent(authentication)
      const device = effectiveDevice(request, authentication.device)
      wsServer.handleUpgrade(request, socket, head, (websocket) => openWs(websocket, authentication, device))
    } catch (error) {
      const status = [400, 401, 403].includes(error?.status) ? error.status : 500
      if (status === 500) warn('Hermes WebSocket upgrade failed')
      rejectUpgrade(socket, status)
    } finally {
      clearTimeout(timer)
      socket.off('error', onError)
    }
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, http)
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', upgrade)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: listenHost, port }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', () => warn('Hermes HTTP listener failed'))
  const address = server.address()

  return {
    address,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve())
        for (const clients of active.values()) for (const client of clients) client.stop()
        for (const socket of sockets) socket.destroy()
        wsServer.close()
      })
      return closing
    },
    disconnect(deviceId, cutoff) {
      if (cutoff === undefined) disconnectedAt.set(deviceId, ++revision)
      else credentialCutoffs.set(deviceId, Math.max(cutoff, credentialCutoffs.get(deviceId) ?? 0))
      for (const client of active.get(deviceId) ?? []) {
        if (cutoff === undefined || client.generation < cutoff) client.stop()
      }
    },
  }
}
