import { createHash, randomUUID } from 'node:crypto'
import { setImmediate as nextTick } from 'node:timers/promises'
import { SESSION_RESUME_METHODS } from './routes.mjs'

const PAGE_SIZE = 100
const FULL_HISTORY_BYTES = 6 * 1024 * 1024
const MAX_PAGES = 512
const REPLAY_LIMIT = 512
const TOOL_TEXT_LIMIT = 8_192
const TOOL_SOURCE_SEQ = Symbol('tool source sequence')
const EXECUTION_GENERATION = 1
const RECEIPT_LIMIT = 4096
const ARCHIVE_FIELDS = new Set(['archived', 'profile', 'request_id', 'expected_revision', 'expected_generation'])
const BRANCH_FIELDS = new Set(['title', 'through_message_id'])

function failure(message, status = 400, rpcCode = -32602) {
  return Object.assign(new Error(message), { status, rpcCode })
}

function archiveConflict(detail) {
  return Object.assign(failure(detail, 409), { httpDetail: detail })
}

function requiredString(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw failure(`${name} is required`)
  return value
}

function getQuery(query, name) {
  return query instanceof URLSearchParams ? query.get(name) : query?.[name]
}

function integer(value, fallback, max, min = 0) {
  if (value == null || value === '') return fallback
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < min || number > max) throw failure('Invalid paging arguments')
  return number
}

function address(sessionId) { return { kind: 'session', sessionId } }
function keyFor(connection, sessionId, profile) { return JSON.stringify([connection.id, profile, sessionId]) }
function seconds(ms) { return typeof ms === 'number' ? ms / 1000 : null }
function hash(values) { return createHash('sha256').update(JSON.stringify(values)).digest('hex') }
function deterministicSessionId(values) {
  const bytes = Buffer.from(hash(values).slice(0, 32), 'hex')
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const str = bytes.toString('hex')
  return `${str.slice(0,8)}-${str.slice(8,12)}-${str.slice(12,16)}-${str.slice(16,20)}-${str.slice(20)}`
}

// Hermes' Agent row addresses a single canonical Bot Chat per profile.
function canonicalSessionId(profile) {
  return deterministicSessionId(['hermes-bot-chat', profile])
}

function textOf(content, type = 'text') {
  return Array.isArray(content) ? content.filter(block => block?.type === type && typeof block.text === 'string').map(block => block.text).join('') : ''
}

function toolText(text) {
  return text.length <= TOOL_TEXT_LIMIT ? text : `${text.slice(0, TOOL_TEXT_LIMIT)}…`
}

function toolCall(data, time) {
  const { callId, name, arguments: raw } = data
  if (typeof callId !== 'string' || !callId || typeof name !== 'string' || !name) return undefined
  let args = {}
  if (typeof raw === 'string' && raw.trim()) {
    args = { arguments: toolText(raw) }
    if (raw.length <= TOOL_TEXT_LIMIT) {
      try {
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed
      } catch { /* retain the original arguments when parsing fails */ }
    }
  }
  // The APK uses args_text as its provisional output if preview is absent.
  return { payload: { tool_id: callId, name, args }, time }
}

function toolResultText(message) {
  const text = textOf(message?.content)
  if (text) return toolText(text)
  return message?.content?.some(block => ['image', 'file'].includes(block.type)) ? '[Attachment]' : ''
}

function reasoningOf(message) {
  return message.role === 'assistant' ? textOf(message.content, 'reasoning') : ''
}

// Injections, hidden system/developer context, and replacement summaries are model-facing records.
function visibleMessage(event) {
  if (event.surfaceOp && event.surfaceOp !== 'append') return undefined
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') return event.data
  if (event.type === 'assistant/message') return event.data?.message
  return undefined
}

function applyToolCall(row, event) {
  const call = toolCall(event.data, event.time)?.payload
  if (!call) return
  row.tool_name = call.name
  // Hermes extracts calls from tool_calls on every REST row, including results.
  row.tool_calls = [{ id: call.tool_id, type: 'function', function: { name: call.name, arguments: call.args } }]
}

function historyRows(records, sessionId, seen = new Set()) {
  const calls = new Map()
  for (const { event } of records) {
    if (event.type === 'tool/call') calls.set(event.data.callId, event)
  }
  const rows = []
  for (const { event } of records) {
    const callId = event.type === 'tool/result' && (!event.surfaceOp || event.surfaceOp === 'append')
      ? event.data.message?.source?.callId : undefined
    const tool = typeof callId === 'string' && callId.length > 0
    const message = tool ? event.data.message : visibleMessage(event)
    if (!message || seen.has(message.id)) continue
    seen.add(message.id)
    const text = tool ? toolResultText(message) : textOf(message.content)
    const reasoning = reasoningOf(message)
    const hasOtherContent = message.content?.some(block => ['image', 'file'].includes(block.type))
    if (!tool && !text && !reasoning && !hasOtherContent) continue
    // The result anchors a single tool card, with stable IDs across history pages.
    const row = { id: event.seq + 1, session_id: sessionId, role: message.role,
      content: text || (hasOtherContent ? '[Attachment]' : ''), timestamp: seconds(event.time), message_uid: message.id,
      active: 1, compacted: 0, observed: 1, api_content: null, codex_message_items: null,
      codex_reasoning_items: null, display_metadata: null, effect_disposition: null,
      finish_reason: null, platform_message_id: null, reasoning: null, reasoning_content: reasoning || null,
      reasoning_details: null, token_count: null, tool_call_id: tool ? callId : null, tool_calls: null, tool_name: null }
    if (tool) {
      const call = calls.get(callId)
      if (call && call.seq < event.seq) applyToolCall(row, call)
      else row[TOOL_SOURCE_SEQ] = event.sourceEventSeqs?.find(seq => Number.isSafeInteger(seq) && seq >= 0 && seq < event.seq)
    }
    rows.push(row)
  }
  return rows
}

function canonicalMessages(rows) {
  // iyg.java describes the CanonicalSnapshot message shape (distinct from REST display rows).
  return rows.map(row => {
    const common = { role: row.role, row_id: row.id, timestamp: row.timestamp }
    if (row.role === 'tool') return { ...common, name: row.tool_name ?? 'tool',
      args: row.tool_calls?.[0].function.arguments ?? {}, tool_call_id: row.tool_call_id, content: row.content }
    return { ...common, text: row.content, ...(row.reasoning_content ? { reasoning: row.reasoning_content } : {}) }
  })
}

function visibleSession(row) {
  return row.origin !== 'subagent' && typeof row.sessionId === 'string'
}

const NULL_SESSION_FIELDS = [
  'actual_cost_usd', 'api_call_count', 'billing_base_url', 'billing_mode', 'billing_provider',
  'cache_read_tokens', 'cache_write_tokens', 'chat_id', 'chat_type', 'compression_failure_cooldown_until',
  'compression_failure_error', 'compression_recovery_deadline', 'cost_source', 'cost_status',
  'display_name', 'end_reason', 'ended_at', 'estimated_cost_usd', 'expiry_finalized', 'git_branch',
  'git_repo_root', 'handoff_error', 'handoff_platform', 'handoff_state', 'input_tokens',
  'last_activity_description', 'last_activity_provenance', 'last_read_at', 'message_count', 'model',
  'origin_json', 'output_tokens', 'parent_session_id', 'pricing_version', 'reasoning_tokens',
  'session_key', 'thread_id', 'title_source', 'tool_call_count', 'tool_names', 'transport_profile', 'user_id',
  'model_config', 'system_prompt', 'system_prompt_hash',
]
const NULL_SESSION_VALUES = Object.fromEntries(NULL_SESSION_FIELDS.map(field => [field, null]))

function summaryRow(item, profile, detail = false) {
  const title = item.projections?.values?.title ?? item.title ?? null
  const lastActive = seconds(item.updatedAt) ?? 0
  const startedAt = seconds(item.createdAt) ?? lastActive
  const model = item.projections?.values?.modelSelection?.next?.model ?? null
  return {
    ...NULL_SESSION_VALUES,
    id: item.sessionId, profile, profile_name: profile, is_default_profile: profile === 'default',
    source: 'gui', cwd: item.projections?.values?.workingDirectory ?? item.cwd ?? null, title, preview: title ?? '', model,
    started_at: startedAt, last_active: lastActive, last_activity_at: lastActive,
    is_active: Boolean(item.running), message_count: item.messageCount ?? (item.blank ? 0 : null),
    hidden: Number(item.sessionId === canonicalSessionId(profile)), unread: false, archived: detail ? Number(Boolean(item.archived)) : Boolean(item.archived),
    pinned: detail ? Number(Boolean(item.pinned)) : Boolean(item.pinned),
    compression_fallback_streak: 0, compression_ineffective_count: 0, rewind_count: 0,
    git_metadata_generation: 0, parent_session_id: item.parentSessionId ?? null,
  }
}

function todoState(sessionId, todos, cursor) {
  return {
    todos: (todos ?? []).map(({ content, status }) => ({ id: hash([sessionId, content]), content, status })),
    revision: cursor + 1,
  }
}

function queueReceipt({ profile, sessionId, id, cursor, authorityEpoch, status = 'queued' }) {
  return { admission_id: id, ref: { profile_id: profile, session_id: sessionId }, sequence: cursor,
    status, outcome: null, authority_epoch: authorityEpoch, execution_generation: EXECUTION_GENERATION }
}

function reserveReceipt(receipts) {
  if (receipts.size < RECEIPT_LIMIT) return
  for (const [key, record] of receipts) {
    if (!record.settled) continue
    receipts.delete(key)
    return
  }
  throw failure('Too many pending conversation requests', 503, -32000)
}

/** Map the Hermes conversation contract to one existing Host's normal DSH Remote calls. */
export function createConversations({ dsh, workspace, logger, interactions }) {
  const subscriptions = new Map()
  const creations = new Map()
  const submissions = new Map()
  const mutations = new Map()
  const authorityEpoch = Date.now()
  let closed = false

  const call = (method, request, signal) => dsh.call('session', method, { request }, signal)

  function restricted(args) { return Array.isArray(args.device?.workspaceIds) }

  async function rawList(signal) {
    const result = await dsh.call('session', 'list', { _request: {} }, signal)
    const items = result.items.filter(visibleSession)
    // DSH's session list omits workspace registry marks, including for cold sessions.
    const marks = dsh.sessionMarks?.()
    return marks ? items.map(item => ({ ...item, archived: marks.archived.has(item.sessionId), pinned: marks.pinned.has(item.sessionId) })) : items
  }

  function archiveFilter(value = 'exclude') {
    switch (value) {
      case 'include': return () => true
      case 'only': return item => Boolean(item.archived)
      case 'exclude': return item => !item.archived
      default: throw failure('Invalid archived filter')
    }
  }

  async function list(args) {
    // Filter before returning any profile/device-visible information.
    const items = await rawList(args.signal)
    if (workspace.filterSessions) return workspace.filterSessions(items, args)
    return restricted(args) ? [] : items
  }

  async function authorize(sessionId, args) {
    const allowed = workspace.authorizeSession ? await workspace.authorizeSession(sessionId, args) : !restricted(args)
    args.signal?.throwIfAborted()
    if (!allowed) throw failure('Session not found', 404, -32004)
  }

  async function rawFind(sessionId, signal) {
    const item = dsh.lookupSession ? await dsh.lookupSession(sessionId, signal) : (await rawList(signal)).find(row => row.sessionId === sessionId)
    return item && visibleSession(item) && item.sessionId === sessionId ? item : undefined
  }

  async function find(sessionId, args) {
    await authorize(sessionId, args)
    const item = await rawFind(sessionId, args.signal)
    if (!item) throw failure('Session not found', 404, -32004)
    return item
  }

  async function canonicalSession(input, signal) {
    const args = typeof input === 'string' ? { profile: input, signal } : input
    const { profile } = args
    const id = canonicalSessionId(profile)
    const item = (await list(args)).find(row => row.sessionId === id)
    if (!item) return undefined
    const row = summaryRow(item, profile)
    return { id, resolved_id: id, root_title: 'Bot Chat', title: row.title ?? 'Bot Chat',
      started_at: row.started_at, last_active: row.last_active, ...(row.message_count == null ? {} : { message_count: row.message_count }) }
  }

  // Hermes handles these names in its own composer. Preserve access to a DSH
  // command or skill of the same name by giving it an explicit mobile alias.
  const mobileCommands = new Set(['new', 'reset', 'discard', 'stop', 'btw', 'compress', 'help', 'commands', 'undo', 'steer', 's', 'yolo'])

  async function commandRows(sessionId, args, discovery) {
    const { signal } = args
    const session = sessionId ? await find(sessionId, args) : undefined
    let commands, skills
    if (discovery && dsh.discoverCatalog) {
      // A draft has no SessionId yet, and a prepared Session need not own a live
      // Agent. Both can read the current preset's standing registrations.
      ({ commands, skills } = await dsh.discoverCatalog(session, signal))
    } else if (sessionId) {
      // Execution must resolve the actual receiving Agent and recheck its catalog.
      commands = await dsh.call('commands', 'list', { agentId: sessionId }, signal)
      try {
        ({ skills } = await dsh.call('skills', 'list', { request: { sessionId } }, signal))
      } catch {
        signal?.throwIfAborted()
        // A failed skill observation must never prevent a native command.
        try {
          skills = (await dsh.discoverCatalog?.(session, signal))?.skills ?? []
        } catch {
          signal?.throwIfAborted()
          skills = []
        }
        logger?.warn?.('Hermes skill catalog unavailable; using the retained command directory')
      }
    } else {
      // Compatibility for Hosts without the local registration read.
      commands = (await permissionOptions(signal)).length ? [{ name: 'permission', description: 'View or change the DSH session permission preset', input: { hint: '[preset]' } }] : []
      skills = []
    }
    const nativeRows = commands.map(command => ({ ...command, kind: 'command' }))
    // The Web model picker is a client contribution backed by normal Session APIs.
    if (!nativeRows.some(row => row.name === 'model')) {
      nativeRows.push({ name: 'model', description: 'View or change the DSH session model', kind: 'model', input: { hint: '[provider/model] [reasoning effort]' } })
    }
    const names = new Set(nativeRows.map(row => row.name))
    const rows = [...nativeRows, ...skills.map(skill => ({ ...skill, kind: 'skill' }))]
    const used = new Set([...mobileCommands, ...rows.map(row => row.name)])
    return rows.map(row => {
      const conflictsWithCommand = row.kind === 'skill' && names.has(row.name)
      const collision = conflictsWithCommand || mobileCommands.has(row.name) || (row.name === 'compact' && row.kind !== 'command')
      if (!collision) return { ...row, alias: row.name }
      let alias = conflictsWithCommand ? `dsh-skill-${row.name}` : `dsh-${row.name}`
      while (used.has(alias)) alias = `dsh-${alias}`
      used.add(alias)
      return { ...row, alias }
    })
  }

  function visibleCommand(row, device) {
    return device.approvals === true || row.kind === 'skill' || row.name === 'permission' && row.kind === 'command'
  }

  function commandDescription(row, device) {
    const description = row.kind === 'command' && row.name === 'permission' && device.approvals !== true ? 'View the DSH session permission preset' : row.description
    return `${row.alias !== row.name ? `DSH /${row.name}: ` : ''}${description}${row.input?.hint ? ` (${row.input.hint})` : ''}`
  }

  async function nativeCommand(sessionId, line, signal) {
    const execution = await dsh.call('commands', 'execute', { agentId: sessionId, line, submittedAttachments: [] }, signal)
    if (!execution?.result) throw failure('The DSH command is no longer available', 409, -32000)
    if (execution.result.kind === 'error') throw failure(execution.result.text, 400)
    return execution.result
  }

  const permissionOptions = async signal => (await dsh.call('permissionPresets', 'catalog', {}, signal)).options

  async function modelOptions(signal) {
    const catalog = await dsh.call('session', 'modelCatalog', {}, signal)
    const models = catalog.groups.flatMap(group => group.models.map(model => ({
      route: `${group.id}/${model.id}`, provider: group.id, model: model.id,
      label: `${group.name} / ${model.name}`, efforts: model.reasoning?.efforts ?? [], description: model.description,
    })))
    return { models, defaultSelection: catalog.default }
  }

  async function modelCommand(sessionId, alias, arg, signal) {
    const { models, defaultSelection } = await modelOptions(signal)
    if (!arg.trim()) {
      const projection = await call('projections', { sessionId }, signal)
      const current = projection?.values?.modelSelection?.next ?? defaultSelection
      const available = models.map(model => `${model.route}${model.efforts.length ? ` [${model.efforts.map(effort => effort.id).join('|')}]` : ''}`)
      const selection = current ? `${current.provider}/${current.model}${current.reasoningEffort ? ` (${current.reasoningEffort})` : ''}` : 'default'
      return { type: 'exec', output: [`Current model: ${selection}`, `Usage: /${alias} provider/model [reasoning effort]`, ...available].join('\n') }
    }
    const [route, effort, ...extra] = arg.trim().split(/\s+/)
    const model = models.find(option => option.route === route)
    if (!model || extra.length || effort && !model.efforts.some(option => option.id === effort)) {
      throw failure(`Unknown model or reasoning effort; use /${alias} to list available models`)
    }
    if (!dsh.selectSessionModel) throw failure('Session model changes are unavailable on this backend', 501, -32000)
    const selected = await dsh.selectSessionModel(sessionId, { provider: model.provider, model: model.model,
      ...(effort ? { reasoningEffort: effort } : {}) }, signal)
    return { type: 'exec', output: `Selected ${selected.provider}/${selected.model}${selected.reasoningEffort ? ` (${selected.reasoningEffort})` : ''}` }
  }

  async function slashCommand(args) {
    const { method, params, device, signal } = args
    const discovery = method === 'commands.catalog' || method === 'complete.slash'
    const sessionId = discovery && !params.session_id ? undefined : requiredString(params.session_id, 'session_id')
    const rows = await commandRows(sessionId, args, discovery)
    const visible = rows.filter(row => visibleCommand(row, device))
    const description = row => commandDescription(row, device)
    if (method === 'commands.catalog') {
      const pairs = visible.map(row => [`/${row.alias}`, description(row)])
      const categories = [
        { name: 'DSH', pairs: visible.filter(row => row.kind !== 'skill').map(row => [`/${row.alias}`, description(row)]) },
        { name: 'Skills', pairs: visible.filter(row => row.kind === 'skill').map(row => [`/${row.alias}`, description(row)]) },
      ].filter(category => category.pairs.length)
      return { pairs, categories, commands: Object.fromEntries(visible.map(row => [`/${row.alias}`, {
        argument_mode: row.name === 'permission' || row.kind === 'model' ? 'mixed' : 'text', slash_exec: true,
      }])) }
    }
    if (method === 'complete.slash') {
      const text = params.text ?? ''
      if (typeof text !== 'string' || text.length > 1024) throw failure('Invalid command text')
      if (!/\s/.test(text)) {
        const items = visible.filter(row => `/${row.alias}`.startsWith(text) || `/${row.name}`.startsWith(text))
          .map(row => ({ text: `/${row.alias}`, meta: description(row) }))
        return { items, replace_from: 0 }
      }
      const match = /^\/([a-z][a-z0-9_-]*)[ \t]+(.*)$/.exec(text)
      const row = visible.find(row => row.alias === match?.[1])
      let items = []
      if (row?.kind === 'command' && row.name === 'permission' && device.approvals === true) {
        items = (await permissionOptions(signal)).filter(option => option.value.startsWith(match[2])).map(option => ({
          text: `/${row.alias} ${option.value}`, display: option.name, meta: option.description,
        }))
      } else if (row?.kind === 'model') {
        const [route, effort] = match[2].split(/[ \t]+/)
        const { models } = await modelOptions(signal)
        items = effort === undefined ? models.filter(model => model.route.startsWith(route)).map(model => ({
          text: `/${row.alias} ${model.route}`, display: model.label, meta: model.description,
        })) : models.find(model => model.route === route)?.efforts.filter(option => option.id.startsWith(effort)).map(option => ({
          text: `/${row.alias} ${route} ${option.id}`, display: option.name, meta: option.description,
        })) ?? []
      }
      return { items, replace_from: 0 }
    }

    let line = params.command
    if (method === 'session.compress') {
      if (params.focus_topic != null && (typeof params.focus_topic !== 'string' || params.focus_topic.trim())) {
        throw failure('Usage: /compact (no arguments)')
      }
      line = '/compact'
    } else if (method === 'command.dispatch') {
      const name = requiredString(params.name, 'name').replace(/^\//, '')
      if (!/^[a-z][a-z0-9_-]*$/.test(name) || params.arg != null && typeof params.arg !== 'string') throw failure('Invalid command')
      line = `/${name}${params.arg ? ` ${params.arg}` : ''}`
    }
    if (typeof line !== 'string' || line.length > 1024 * 1024) throw failure('Invalid command text')
    if (!line.startsWith('/')) line = `/${line}`
    const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/.exec(line)
    const row = rows.find(row => row.alias === match?.[1]) ?? rows.find(row => row.name === match?.[1])
    if (!row) return undefined
    if (method === 'session.compress' && row.kind !== 'command') throw failure('The DSH compact command is unavailable', 409, -32000)
    const rawInput = line.slice(match[0].length)
    const arg = rawInput.trim()
    if (!visibleCommand(row, device) || row.kind === 'command' && row.name === 'permission' && arg && device.approvals !== true) {
      throw failure('This device cannot execute this DSH command', 403, -32003)
    }
    if (row.kind === 'model') return modelCommand(sessionId, row.alias, arg, signal)
    const nativeLine = `/${row.name}${rawInput}`
    if (row.kind === 'skill') return { type: 'skill', message: nativeLine, display: nativeLine }
    if (row.name === 'permission' && arg && !(await permissionOptions(signal)).some(option => option.value === arg)) {
      throw failure('Unknown DSH permission preset; use /permission to list available presets')
    }
    const result = await nativeCommand(sessionId, row.name === 'permission' ? `/permission${arg ? ` ${arg}` : ''}` : nativeLine, signal)
    if (method === 'session.compress') return { status: 'ok', compressed: result.sourceEventSeq !== undefined, message: result.text ?? '' }
    return { type: 'exec', output: result.text ?? '' }
  }

  async function verifyBranchMessage(sessionId, atSeq, cursor, signal) {
    const missing = () => failure('The branch message is not part of this conversation', 409, -32000)
    if (atSeq > cursor) throw missing()
    const page = await call('events', { address: address(sessionId), throughSeq: atSeq, beforeSeq: atSeq + 1, maxMessages: 1 }, signal)
    const last = page.records.at(-1)
    const [row] = last?.event.seq === atSeq ? historyRows([last], sessionId) : []
    if (!row || !['user', 'assistant'].includes(row.role) || !row.content.trim()) throw missing()
  }

  async function branchMutation(args) {
    const { params, device, profile, signal } = args
    if (device.approvals !== true) throw failure('This device cannot execute this DSH command', 403, -32003)
    const sessionId = requiredString(params.session_id, 'session_id')
    const requestId = requiredString(params.request_id, 'request_id')
    if (params.expected_generation !== EXECUTION_GENERATION) {
      throw Object.assign(failure('Execution generation changed', 409, -32000), { rpcReason: 'stale_generation' })
    }
    if (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0) throw failure('Invalid expected revision')
    const payload = params.payload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some(key => !BRANCH_FIELDS.has(key))) throw failure('Invalid branch payload')
    const { title: requestedTitle, through_message_id: rowId } = payload
    if (requestedTitle != null && (typeof requestedTitle !== 'string' || requestedTitle.length > 1024)) throw failure('Invalid branch title')
    if (rowId != null && (!Number.isSafeInteger(rowId) || rowId < 1)) throw failure('Invalid branch message boundary')
    const title = requestedTitle?.trim()
    const source = await find(sessionId, args)
    const key = hash(['branch', profile, sessionId, device.id, requestId])
    const fingerprint = JSON.stringify([title || null, rowId ?? null])
    let record = mutations.get(key)
    if (record) {
      if (record.fingerprint !== fingerprint) throw failure('Branch request ID was reused with different parameters', 409)
      if (record.promise) {
        const receipt = await record.promise
        await authorize(receipt.branched_session_id, args)
        return receipt
      }
    } else {
      reserveReceipt(mutations)
      record = { fingerprint }
      mutations.set(key, record)
    }
    const operation = async () => {
      if (!record.childId) {
        const before = await call('state', { sessionId }, signal)
        if (before.running || before.queue?.length || before.pendingInput?.length) {
          throw Object.assign(failure('Stop the current turn before branching this chat', 409, -32000), { rpcReason: 'session_busy' })
        }
        if (params.expected_revision > before.cursor + 1 || rowId == null && params.expected_revision !== before.cursor + 1) {
          throw Object.assign(failure('Session revision changed', 409, -32000), { rpcReason: 'revision_conflict' })
        }
        const atSeq = rowId == null ? undefined : rowId - 1
        if (atSeq !== undefined) await verifyBranchMessage(sessionId, atSeq, before.cursor, signal)
        if (typeof dsh.forkSession !== 'function') throw failure('Session branching is unavailable on this backend', 501, -32601)
        if (restricted(args)) await authorize(sessionId, args)
        try {
          record.childId = await dsh.forkSession(sessionId, atSeq, signal)
        } catch (error) {
          if (error?.code === 'session/not-found') throw failure('Session not found', 404, -32004)
          if (error?.code === 'session/fork-unavailable') throw failure('This conversation has no branch point at the requested position', 409, -32000)
          const { sessionId: childId, workspaceId } = error?.details ?? {}
          if (error?.code !== 'session/workspace-attach-failed' || !childId || !workspaceId) throw error
          // DSH has already created the child. Keep its identity for recovery.
          record.childId = childId
          record.workspaceId = workspaceId
        }
        const sourceTitle = source.projections?.values?.title ?? source.title
        record.title = title || (sourceTitle ? `Branch of ${sourceTitle}` : 'Branched chat')
      }
      if (record.workspaceId) {
        if (!dsh.ensureWorkspaceMembership || restricted(args) && !args.device.workspaceIds.includes(record.workspaceId)) {
          throw failure('Could not attach the branch to an authorized workspace', 409, -32000)
        }
        await dsh.ensureWorkspaceMembership({ workspaceId: record.workspaceId, sessionId: record.childId, sourceSessionId: sessionId }, signal)
        record.workspaceId = undefined
      }
      await authorize(record.childId, args)
      if (record.title) {
        await call('rename', { sessionId: record.childId, title: record.title }, signal)
        record.title = undefined
      }
      const after = await call('state', { sessionId }, signal)
      return {
        session_id: sessionId, operation: 'branch', request_id: requestId,
        revision: after.cursor + 1, execution_generation: EXECUTION_GENERATION,
        branched_session_id: record.childId,
      }
    }
    record.promise = operation()
    record.promise.then(() => { record.settled = true }, () => {
      if (mutations.get(key) !== record) return
      if (record.childId) record.promise = undefined
      else mutations.delete(key)
    })
    return record.promise
  }

  async function compactMutation(args) {
    const { params, device, profile, signal } = args
    if (device.approvals !== true) throw failure('This device cannot execute this DSH command', 403, -32003)
    const sessionId = requiredString(params.session_id, 'session_id')
    const requestId = requiredString(params.request_id, 'request_id')
    if (params.expected_generation !== EXECUTION_GENERATION) throw failure('Execution generation changed', 409)
    if (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0) throw failure('Invalid expected revision')
    const payload = params.payload
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).some(key => key !== 'focus')) {
      throw failure('Invalid compact payload')
    }
    if (payload.focus != null && (typeof payload.focus !== 'string' || payload.focus.trim())) throw failure('Usage: /compact (no arguments)')
    await find(sessionId, args)
    const key = hash([profile, sessionId, device.id, requestId])
    let record = mutations.get(key)
    if (record?.promise) return record.promise
    if (!record) {
      reserveReceipt(mutations)
      record = {}
      mutations.set(key, record)
    }
    const operation = async () => {
      if (!record.result) {
        const before = await call('state', { sessionId }, signal)
        // The APK may retain an older snapshot revision between turns. DSH's
        // compact command validates the actual idle/history state before committing.
        if (params.expected_revision > before.cursor + 1) throw failure('Session revision changed', 409)
        const result = await slashCommand({ ...args, method: 'session.compress', params: { session_id: sessionId } })
        if (!result) throw failure('The DSH compact command is unavailable', 409, -32000)
        // Record the completed command before the fallible read. A retry only
        // reconstructs the final revision from the current state.
        record.before = before.cursor
        record.result = result
      }
      const after = await call('state', { sessionId }, signal)
      return { ...record.result, session_id: sessionId, target_session_id: sessionId, request_id: requestId,
        revision: Math.max(record.before, after.cursor) + 1, execution_generation: EXECUTION_GENERATION }
    }
    record.promise = operation()
    record.promise.then(() => { record.settled = true }, () => {
      if (mutations.get(key) !== record) return
      if (record.result) record.promise = undefined
      else mutations.delete(key)
    })
    return record.promise
  }

  // Traverse backward against one inclusive cut, and stop as soon as the caller
  // has its window. DSH's page budget counts model-facing append events as well.
  async function* historyPages(sessionId, signal, maxMessages = PAGE_SIZE, opening) {
    let page = opening ?? await call('events', { address: address(sessionId), maxMessages }, signal)
    const cursor = page.cursor
    for (let index = 1; ; index++) {
      signal?.throwIfAborted()
      yield page
      if (!page.hasMore) return
      if (index >= MAX_PAGES) throw failure('Conversation history exceeds the supported page budget', 413, -32000)
      const beforeSeq = page.records[0]?.event?.seq
      if (!Number.isSafeInteger(beforeSeq) || beforeSeq <= 0) throw failure('DSH history cursor did not advance', 502, -32000)
      page = await call('events', { address: address(sessionId), throughSeq: cursor, beforeSeq, maxMessages }, signal)
      if (page.cursor !== cursor || !(page.records[0]?.event?.seq < beforeSeq) || page.records.at(-1)?.event?.seq !== beforeSeq - 1) {
        throw failure('DSH history cursor did not advance', 502, -32000)
      }
    }
  }

  async function fillToolCalls(rows, sessionId, signal) {
    for (const row of rows) {
      if (row.role !== 'tool' || row.tool_calls) continue
      const source = row[TOOL_SOURCE_SEQ]
      delete row[TOOL_SOURCE_SEQ]
      // Current DSH stores the exact call sequence on the result. Older logs
      // can still match by call ID in the preceding history window.
      const beforeSeq = source === undefined ? row.id - 1 : source + 1
      if (beforeSeq <= 0) continue
      const page = await call('events', {
        address: address(sessionId), beforeSeq, maxMessages: source === undefined ? PAGE_SIZE : 1,
      }, signal)
      const record = page.records.findLast(({ event }) => event.type === 'tool/call' && event.data.callId === row.tool_call_id)
      if (record) applyToolCall(row, record.event)
    }
    return rows
  }

  async function fullSnapshotMessages(sessionId, signal, snapshot, byteLimit) {
    const seen = new Set()
    const pages = []
    let bytes = 0
    for await (const page of historyPages(sessionId, signal, PAGE_SIZE, snapshot)) {
      const rows = historyRows(page.records, sessionId, seen)
      const messages = canonicalMessages(await fillToolCalls(rows, sessionId, signal))
      bytes += Buffer.byteLength(JSON.stringify(messages))
      if (bytes > byteLimit) throw failure('Conversation history is too large for this client to load in one snapshot', 413, -32000)
      pages.push(messages)
    }
    return pages.reverse().flat()
  }

  async function messageWindow(sessionId, signal, { limit, offset, order }) {
    const oldest = order === 'oldest' || order === 'asc'
    const maxMessages = Math.min(500, Math.max(1, offset >= 500 ? 500 : offset + limit))
    const seen = new Set()
    let skipped = 0
    const rows = []
    if (oldest) {
      // The history endpoint only pages backward. A fixed cut and an exclusive
      // absolute event boundary let us walk early windows without reading the tail.
      const opening = await call('events', { address: address(sessionId), maxMessages }, signal)
      if (!opening.hasMore) return fillToolCalls(historyRows(opening.records, sessionId).slice(offset, offset + limit), sessionId, signal)
      const step = 500
      for (let start = 0, pages = 0; start <= opening.cursor && rows.length < limit; start += step, pages++) {
        signal?.throwIfAborted()
        if (pages >= MAX_PAGES) throw failure('Conversation history exceeds the supported page budget', 413, -32000)
        const beforeSeq = Math.min(start + step, opening.cursor + 1)
        const page = await call('events', { address: address(sessionId), throughSeq: opening.cursor, beforeSeq, maxMessages: step }, signal)
        if (page.cursor !== opening.cursor || !(page.records[0]?.event?.seq <= start) || page.records.at(-1)?.event?.seq !== beforeSeq - 1) {
          throw failure('DSH history cursor did not advance', 502, -32000)
        }
        for (const row of historyRows(page.records.filter(({ event }) => event.seq >= start && event.seq < beforeSeq), sessionId, seen)) {
          if (skipped < offset) skipped++
          else rows.push(row)
          if (rows.length === limit) break
        }
      }
      return fillToolCalls(rows, sessionId, signal)
    }
    for await (const page of historyPages(sessionId, signal, maxMessages)) {
      for (const row of historyRows(page.records, sessionId, seen).reverse()) {
        if (skipped < offset) skipped++
        else rows.push(row)
        if (rows.length === limit) break
      }
      if (rows.length === limit) break
    }
    return fillToolCalls(order === 'latest' ? rows.reverse() : rows, sessionId, signal)
  }

  function stop(subscription) {
    subscription.controller.abort()
    subscription.connection.signal.removeEventListener('abort', subscription.abort)
    if (subscriptions.get(subscription.key) === subscription) subscriptions.delete(subscription.key)
  }

  function canDeliver(subscription) {
    if (subscription.signal.aborted) return false
    const args = subscription.interactionArgs
    if (restricted(args) && workspace.canDeliverSession?.(subscription.sessionId, args) !== true) {
      stop(subscription)
      return false
    }
    return true
  }

  function publish(subscription, type, payload = {}) {
    if (!canDeliver(subscription)) return
    const event = { type, session_id: subscription.sessionId, seq: ++subscription.seq,
      replay_epoch: subscription.epoch, execution_generation: EXECUTION_GENERATION, payload }
    subscription.replay.push(event)
    if (subscription.replay.length > REPLAY_LIMIT) subscription.replay.shift()
    subscription.connection.emit(event)
  }

  function changed(subscription) {
    publish(subscription, 'sessions.changed', { profile: subscription.profile })
  }

  function streamChunk(subscription, chunk) {
    if (typeof chunk?.text !== 'string') return
    if (chunk.type === 'text-delta') {
      subscription.attemptText += chunk.text
      publish(subscription, 'message.delta', { text: chunk.text })
    } else if (chunk.type === 'reasoning-delta') {
      subscription.attemptReasoning += chunk.text
      publish(subscription, 'reasoning.delta', { text: chunk.text })
    }
  }

  function assistantFrame(subscription, frame) {
    if (frame.type === 'start' && frame.attemptId !== subscription.attemptId) {
      subscription.attemptId = frame.attemptId
      subscription.attemptText = ''
      subscription.attemptReasoning = ''
      subscription.nextChunkIndex = 0
      if (!subscription.started) {
        subscription.started = true
        publish(subscription, 'message.start', {})
        // A synthetic start also clears the APK's list. Restore our current DSH state.
        publish(subscription, 'todo.updated', subscription.todoState)
      }
    } else if (frame.type === 'chunk' && frame.attemptId === subscription.attemptId) {
      if (frame.index < subscription.nextChunkIndex) return
      if (frame.index !== subscription.nextChunkIndex) throw failure('DSH assistant stream has a chunk gap', 502, -32000)
      subscription.nextChunkIndex++
      streamChunk(subscription, frame.chunk)
    }
  }

  function observeAdmission(subscription, requestId, status, cursor) {
    if (typeof requestId !== 'string' || !requestId) return
    subscription.admissions.delete(requestId)
    subscription.admissions.set(requestId, { status, cursor: cursor + 1 })
    if (status === 'started') subscription.activeInputs.add(requestId)
    if (subscription.admissions.size > REPLAY_LIMIT) {
      const oldest = subscription.admissions.keys().next().value
      subscription.admissions.delete(oldest)
      subscription.activeInputs.delete(oldest)
    }
  }

  function processEvent(subscription, event) {
    if (event.seq <= subscription.cursor) return
    if (event.seq !== subscription.cursor + 1) throw failure('DSH stream has a history gap', 502, -32000)
    subscription.cursor = event.seq
    const data = event.data ?? {}
    switch (event.type) {
      case 'turn/start':
        subscription.activeInputs.clear()
        subscription.started = true
        subscription.turnText = ''
        subscription.turnReasoning = ''
        subscription.attemptText = ''
        subscription.attemptReasoning = ''
        subscription.attemptId = undefined
        subscription.todoState = todoState(subscription.sessionId, null, event.seq)
        publish(subscription, 'message.start', {})
        publish(subscription, 'todo.updated', subscription.todoState)
        break
      case 'todo/write':
        subscription.todoState = todoState(subscription.sessionId, data.todos, event.seq)
        publish(subscription, 'todo.updated', subscription.todoState)
        break
      case 'agent/inbox/spliced':
        for (const item of data.inserted ?? []) {
          observeAdmission(subscription, item.source?.rpcId, 'queued', event.seq)
        }
        break
      case 'user/message':
        if (visibleMessage(event)) {
          const id = data.source?.rpcId
          observeAdmission(subscription, id, 'started', event.seq)
          changed(subscription)
        }
        break
      case 'assistant/message': {
        const message = visibleMessage(event)
        if (!message) break
        const text = textOf(message.content)
        const reasoning = reasoningOf(message)
        if (reasoning.startsWith(subscription.attemptReasoning)) {
          const tail = reasoning.slice(subscription.attemptReasoning.length)
          if (tail) publish(subscription, 'reasoning.delta', { text: tail })
        }
        if (text.startsWith(subscription.attemptText)) {
          const tail = text.slice(subscription.attemptText.length)
          if (tail) publish(subscription, 'message.delta', { text: tail })
        }
        // Committed blocks own the final response; a history refresh reconciles replaced previews.
        subscription.turnText += text
        subscription.turnReasoning += reasoning
        subscription.attemptText = ''
        subscription.attemptReasoning = ''
        subscription.attemptId = undefined
        changed(subscription)
        break
      }
      case 'assistant/attempt':
        subscription.attemptText = ''
        subscription.attemptReasoning = ''
        subscription.attemptId = undefined
        break
      case 'tool/call': {
        const tool = toolCall(data, event.time)
        if (tool) {
          subscription.toolCalls.set(data.callId, tool)
          publish(subscription, 'tool.start', tool.payload)
        }
        break
      }
      case 'tool/result': {
        if (event.surfaceOp && event.surfaceOp !== 'append') break
        const callId = data.message?.source?.callId
        const tool = subscription.toolCalls.get(callId)
        if (tool) {
          publish(subscription, 'tool.complete', { ...tool.payload, result_text: toolResultText(data.message),
            duration_s: seconds(Math.max(0, event.time - tool.time)) })
          subscription.toolCalls.delete(callId)
        }
        break
      }
      case 'session/title':
        if (typeof data.title === 'string') {
          subscription.info.title = data.title
          publish(subscription, 'session.title', { session_id: subscription.sessionId, title: data.title })
        }
        changed(subscription)
        break
      case 'model/selection':
        if (typeof data.model === 'string' && typeof data.provider === 'string') {
          Object.assign(subscription.info, { model: data.model, provider: data.provider,
            reasoning_effort: data.reasoningEffort === 'off' ? 'none' : data.reasoningEffort ?? null })
          publish(subscription, 'session.info', { ...subscription.info, revision: event.seq + 1 })
          changed(subscription)
        }
        break
      case 'turn/end':
        for (const id of subscription.activeInputs) observeAdmission(subscription, id, 'terminal', event.seq)
        subscription.activeInputs.clear()
        publish(subscription, 'message.complete', { text: subscription.turnText,
          ...(subscription.turnReasoning ? { reasoning: subscription.turnReasoning } : {}),
          status: data.reason?.kind === 'completed' ? 'completed' : 'interrupted' })
        subscription.started = false
        subscription.turnText = ''
        subscription.turnReasoning = ''
        subscription.attemptText = ''
        subscription.attemptReasoning = ''
        subscription.attemptId = undefined
        subscription.toolCalls.clear()
        changed(subscription)
        break
    }
  }

  function flushClarification(subscription) {
    const pending = subscription.questionProjection
    if (!pending || pending.asOfSeq > subscription.cursor || !canDeliver(subscription)) return
    subscription.questionProjection = undefined
    interactions.syncSession(subscription.interactionArgs, subscription.questionBinding, pending.values)
  }

  function refreshClarification(subscription) {
    subscription.questionVersion = (subscription.questionVersion ?? 0) + 1
    subscription.questionProjection = undefined
    if (subscription.questionRefresh) return
    const refresh = async () => {
      let version
      do {
        version = subscription.questionVersion
        try {
          const projection = await call('projections', { sessionId: subscription.sessionId }, subscription.signal)
          if (version === subscription.questionVersion && projection && canDeliver(subscription)) {
            subscription.questionProjection = projection
            flushClarification(subscription)
          }
        } catch {
          if (!subscription.signal.aborted) logger?.warn?.('Could not refresh mobile clarification state')
        }
      } while (!subscription.signal.aborted && version !== subscription.questionVersion)
      subscription.questionRefresh = false
    }
    subscription.questionRefresh = true
    void refresh()
  }

  async function waitForReply(subscription, afterReply) {
    if (!afterReply) return nextTick(undefined, { signal: subscription.signal })
    const { signal } = subscription
    signal.throwIfAborted()
    let abort
    try {
      await Promise.race([afterReply, new Promise((_, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
      })])
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', abort)
    }
  }

  async function consume(subscription, iterator, snapshot, afterReply) {
    try {
      // Wait for the transport to enqueue this exact snapshot reply.
      await waitForReply(subscription, afterReply)
      if (!canDeliver(subscription)) return
      const { interactionArgs, questionBinding } = subscription
      if (questionBinding) interactions.syncSession(interactionArgs, questionBinding, snapshot.projections?.values, true)
      const attempt = snapshot.assistantStream?.activeAttempt
      // The APK ignores todo_state in the reply. An active attempt publishes the
      // same baseline after its synthetic message.start, before replaying chunks.
      if (!attempt) publish(subscription, 'todo.updated', subscription.todoState)
      else if (!subscription.signal.aborted) {
        assistantFrame(subscription, { type: 'start', attemptId: attempt.attemptId })
        for (const item of attempt.stream) {
          if (item.type === 'text-chunks' || item.type === 'reasoning-chunks') {
            const type = item.type === 'text-chunks' ? 'text-delta' : 'reasoning-delta'
            for (const text of item.texts) streamChunk(subscription, { type, text })
          } else if (item.type === 'chunk') streamChunk(subscription, item.chunk)
        }
        subscription.nextChunkIndex = attempt.nextIndex
      }
      for (const tool of subscription.toolCalls.values()) publish(subscription, 'tool.start', tool.payload)
      while (!subscription.signal.aborted) {
        const { value, done } = await iterator.next()
        if (done) break
        if (!canDeliver(subscription)) break
        if (value.type === 'event') {
          processEvent(subscription, value.event)
          const { type, data } = value.event
          if (questionBinding && (type === 'tool/result' || type === 'tool/ptc-dispatch' || type === 'agent/inbox/spliced'
            || (type === 'user/message' && data?.source?.kind === 'user-question-reply'))) {
            refreshClarification(subscription)
          }
          if (questionBinding) flushClarification(subscription)
        } else if (value.type === 'assistant-stream') assistantFrame(subscription, value.frame)
        else throw failure('Unexpected DSH stream frame', 502, -32000)
      }
      if (!subscription.signal.aborted) throw failure('DSH stream ended', 502, -32000)
    } catch {
      if (!subscription.signal.aborted) {
        logger?.warn?.('DSH Session follow ended; requiring a fresh snapshot')
        subscription.ended = true
        try { publish(subscription, 'session.replay_gap', {}) } catch { /* socket closed */ }
      }
    } finally {
      subscription.controller.abort()
      try { await iterator.return?.() } catch { /* original stream error handled above */ }
    }
  }

  async function openingTurn(subscription, snapshot, state) {
    const { cursor } = snapshot
    const exact = state.cursor === cursor
    const attempt = snapshot.assistantStream?.activeAttempt
    let running = exact ? state.running : Boolean(attempt)
    if (exact && !running) return false
    // Find the nearest turn boundary, reading earlier pages only when this active
    // turn (or a concurrent state read) extends outside the opening history cut.
    const pages = []
    for await (const page of historyPages(subscription.sessionId, subscription.signal, PAGE_SIZE, snapshot)) {
      const boundary = page.records.findLastIndex(({ event }) => event.type === 'turn/start' || event.type === 'turn/end')
      if (boundary !== -1) {
        const start = page.records[boundary].event.type === 'turn/start'
        if (!exact && !attempt) running = start
        if (start && running) pages.push(page.records.slice(boundary + 1))
        break
      }
      pages.push(page.records)
    }
    if (!running) return false
    for (const page of pages.reverse()) {
      for (const { event } of page) {
        const data = event.data ?? {}
        if (event.type === 'assistant/message') {
          const message = visibleMessage(event)
          if (message) {
            subscription.turnText += textOf(message.content)
            subscription.turnReasoning += reasoningOf(message)
          }
        } else if (event.type === 'user/message' && visibleMessage(event) && data.source?.rpcId) {
          observeAdmission(subscription, data.source.rpcId, 'started', event.seq)
        } else if (event.type === 'tool/call') {
          const tool = toolCall(data, event.time)
          if (tool) subscription.toolCalls.set(data.callId, tool)
        } else if (event.type === 'tool/result' && (!event.surfaceOp || event.surfaceOp === 'append')) {
          subscription.toolCalls.delete(data.message?.source?.callId)
        }
      }
    }
    return true
  }

  async function attach(args, summary) {
    const { connection, sessionId, profile, signal, params } = args
    const omitted = params.omit_messages === true || params.defer_history === true && params.omit_messages !== false
    if (!connection || connection.signal.aborted) throw failure('An active connection is required', 409, -32000)
    if (closed) throw failure('Adapter is closed', 503, -32000)
    // Office is a fixed chat and can predate the configured workspace. Apply a
    // new explicit default on idle opens, preserving its history and identity.
    if (!restricted(args) && sessionId === canonicalSessionId(profile)) {
      const target = await workspace.resolveConfiguredDefault?.(signal)
      if (target && target !== (summary.projections?.values?.workingDirectory ?? summary.cwd)) {
        const state = await call('state', { sessionId }, signal)
        if (!state.running && !state.queue?.length && !state.pendingInput?.length) {
          if (!dsh.setCwd) throw failure('Working directory changes are unavailable', 501, -32601)
          const cwd = await dsh.setCwd(sessionId, target, signal)
          summary = { ...summary, cwd: typeof cwd === 'string' ? cwd : cwd.cwd }
        }
      }
    }
    const key = keyFor(connection, sessionId, profile)
    const previous = subscriptions.get(key)
    if (previous) stop(previous)
    const controller = new AbortController()
    const subscription = { key, connection, profile, sessionId, controller,
      signal: AbortSignal.any([controller.signal, connection.signal]), epoch: randomUUID(), id: randomUUID(),
      seq: 0, replay: [], cursor: -1, started: false,
      attemptText: '', turnText: '', attemptReasoning: '', turnReasoning: '', toolCalls: new Map(),
      admissions: new Map(), activeInputs: new Set() }
    subscription.abort = () => stop(subscription)
    connection.signal.addEventListener('abort', subscription.abort, { once: true })
    subscriptions.set(key, subscription)
    subscription.interactionArgs = { connection, device: args.device, profile, sessionId }
    subscription.questionBinding = interactions?.bindSession(subscription.interactionArgs, subscription.signal)
    const abortOpening = () => controller.abort()
    signal?.addEventListener('abort', abortOpening, { once: true })
    let iterator
    try {
      signal?.throwIfAborted()
      const iterable = await dsh.stream('session', 'follow', { request: { address: address(sessionId),
        activate: true, assistantStream: true, maxMessages: omitted ? 1 : PAGE_SIZE } }, subscription.signal)
      iterator = iterable[Symbol.asyncIterator]()
      const opening = await iterator.next()
      if (opening.done || opening.value.type !== 'snapshot' || opening.value.header?.id !== sessionId) throw failure('DSH did not return the requested Session snapshot', 502, -32000)
      const snapshot = opening.value
      const state = await call('state', { sessionId }, subscription.signal)
      subscription.cursor = snapshot.cursor
      subscription.todoState = todoState(sessionId, snapshot.projections?.values?.todos, snapshot.cursor)
      const rows = historyRows(snapshot.records, sessionId)
      // Hermes explicitly disables both flags when converting a branch's absolute
      // REST message ordinal into a canonical row ID. A partial window can select
      // the wrong row, so this mode needs a complete snapshot or an error.
      const fullHistory = params.omit_messages === false && params.defer_history === false
      let messages = []
      if (fullHistory) {
        const byteLimit = params.display_projection === true ? FULL_HISTORY_BYTES / 2 : FULL_HISTORY_BYTES
        messages = await fullSnapshotMessages(sessionId, subscription.signal, snapshot, byteLimit)
      } else if (!omitted) {
        messages = canonicalMessages(await fillToolCalls(rows.slice(-PAGE_SIZE), sessionId, subscription.signal))
      }
      const running = await openingTurn(subscription, snapshot, state)
      const queue = state.cursor === snapshot.cursor ? state.queue ?? [] : []
      for (const item of queue) observeAdmission(subscription, item.rpcId, 'queued', snapshot.cursor)
      const pending = queue.filter(item => item.placement === 'queued' && item.rpcId && textOf(item.content)).map(item => ({
        ...queueReceipt({ profile, sessionId, id: item.rpcId, cursor: snapshot.cursor + 1, authorityEpoch }),
        input_id: item.rpcId, text: textOf(item.content),
      }))
      const selection = snapshot.projections?.values?.modelSelection?.next ?? summary.projections?.values?.modelSelection?.next ?? dsh.defaultModelSelection?.()
      const info = { desktop_protocol: 'hermes-gateway-v1', profile_id: profile, profile_name: profile,
        cwd: snapshot.projections?.values?.workingDirectory ?? summary.cwd ?? snapshot.header.cwd, title: snapshot.projections?.values?.title ?? summary.projections?.values?.title,
        source: 'gui', started_at: seconds(snapshot.header.createdAt), model: selection?.model, provider: selection?.provider,
        reasoning_effort: selection?.reasoningEffort === 'off' ? 'none' : selection?.reasoningEffort }
      subscription.info = info
      // Recheck membership after opening, before returning any history or prompts.
      if (restricted(args)) await authorize(sessionId, args)
      subscription.signal.throwIfAborted()
      subscription.ready = true
      signal?.removeEventListener('abort', abortOpening)
      if (subscription.questionBinding) {
        interactions.syncSession(subscription.interactionArgs, subscription.questionBinding, snapshot.projections?.values)
      }
      subscription.done = consume(subscription, iterator, snapshot, args.afterReply)
      // The APK uses prompts to restore its authority request IDs after resuming.
      const prompts = interactions?.pending(subscription.interactionArgs, true) ?? []
      const message_count = fullHistory ? messages.length : Math.max(rows.length + Number(snapshot.hasMore), summary.messageCount ?? 0)
      // `messages` is mandatory in CanonicalSnapshot; `display_messages` is
      // optional and the legacy authority normalization reads only `messages`.
      return { session_id: sessionId, stored_session_id: sessionId, messages,
        ...(params.display_projection === true ? { display_messages: messages } : {}),
        ...(omitted ? { messages_omitted: true } : {}),
        message_count, running, authority_epoch: authorityEpoch, replay_epoch: subscription.epoch,
        last_sequence: 0, subscription_id: subscription.id, revision: snapshot.cursor + 1,
        execution_generation: EXECUTION_GENERATION, pending, prompts, open_requests: [], todo_state: subscription.todoState, info }
    } catch (error) {
      stop(subscription)
      try { await iterator?.return?.() } catch { /* preserve original error */ }
      throw error
    } finally {
      signal?.removeEventListener('abort', abortOpening)
    }
  }

  async function create(args) {
    const { profile, device, params, signal } = args
    if (params.title != null && params.title !== '') requiredString(params.title, 'title')
    const quickChat = params.hidden === true && params.follow_profile_config === true && params.title === 'Bot Chat'
      && params.source === 'gui' && (params.cwd == null || params.cwd === '')
    if (params.parent_session_id || params.messages?.length || params.agentPreset || params.model || params.provider || params.close_on_disconnect === true || params.hidden === true && !quickChat) {
      throw failure('Only ordinary workspace conversations are supported')
    }
    if (quickChat && restricted(args)) {
      const sessionId = canonicalSessionId(profile)
      // A scoped device can open a canonical chat only if it is already a
      // member of one of its workspaces. Never create an owner-level chat for it.
      return attach({ ...args, sessionId }, await find(sessionId, args))
    }
    const location = quickChat ? undefined : await workspace.resolveCwd(params.cwd, args, { forCreation: true })
    const createKey = params.request_id ?? params.idempotency_key
    if (createKey != null) requiredString(createKey, 'request_id')
    const reserved = quickChat ? canonicalSessionId(profile)
      : createKey == null ? randomUUID() : deterministicSessionId(['hermes-create', profile, device.id, createKey])
    const fingerprint = quickChat ? JSON.stringify(['Bot Chat']) : JSON.stringify([location.cwd ?? location, params.title ?? null])
    let record = creations.get(reserved)
    if (record && record.fingerprint !== fingerprint) throw failure('Creation request ID was reused with different parameters', 409)
    if (!record) {
      reserveReceipt(creations)
      record = { fingerprint }
      const operation = async () => {
        const recover = async existing => {
          if (!existing) return undefined
          if (!quickChat && existing.cwd !== (location.cwd ?? location)) throw failure('Creation request ID belongs to a different workspace', 409)
          signal?.throwIfAborted()
          // A failed DSH workspace bind can leave a durable reserved Session.
          // Repair membership only for that exact identity and its resolved cwd.
          if (location?.workspaceId && dsh.ensureWorkspaceMembership) {
            await dsh.ensureWorkspaceMembership({ workspaceId: location.workspaceId, sessionId: reserved, cwd: location.cwd }, signal)
          }
          await authorize(reserved, args)
          if (params.title && existing.blank && !existing.projections?.values?.title) await call('rename', { sessionId: reserved, title: requiredString(params.title, 'title') }, signal)
          return reserved
        }
        const existing = await rawFind(reserved, signal)
        if (existing) return recover(existing)
        // The canonical chat uses a permitted default directory without joining
        // a Project. Its location is retained when any device opens it again.
        const resolved = quickChat ? await workspace.resolveCwd(undefined, { ...args, device: undefined }) : location
        const request = !quickChat && resolved.workspaceId ? { workspaceId: resolved.workspaceId } : { cwd: resolved.cwd ?? resolved }
        let created
        try {
          created = await call('create', { ...request, sessionId: reserved }, signal)
        } catch (error) {
          signal?.throwIfAborted()
          if (error?.code !== 'session/workspace-attach-failed' || !location?.workspaceId || !dsh.ensureWorkspaceMembership) throw error
          const recovered = await recover(await rawFind(reserved, signal))
          if (!recovered) throw error
          return recovered
        }
        const sessionId = requiredString(created.sessionId, 'DSH SessionId')
        await authorize(sessionId, args)
        if (params.title) await call('rename', { sessionId, title: requiredString(params.title, 'title') }, signal)
        return sessionId
      }
      record.promise = operation()
      creations.set(reserved, record)
      record.promise.catch(() => { if (creations.get(reserved) === record) creations.delete(reserved) })
      // Reserved identities still recover from DSH after receipt eviction.
      record.promise.then(() => { record.settled = true }, () => {})
    }
    const sessionId = await record.promise
    return attach({ ...args, sessionId }, await find(sessionId, args))
  }

  async function submit(args, sessionId, subscription, item) {
    const { params, signal, device, profile } = args
    if (typeof params.text !== 'string' || !params.text.trim() || params.text.length > 1024 * 1024) throw failure('A non-empty text prompt is required')
    if (params.attachments?.length || params.api_text || params.model_override || params.voice_turn || params.truncate_before_user_ordinal != null || params.truncate_before_row_id != null || params.truncate_before_message_id != null) {
      throw failure('Unsupported prompt content or mutation')
    }
    const inputId = requiredString(params.submission_id ?? params.input_id, 'submission_id')
    const requestId = `hermes-${hash([profile, sessionId, device.id, inputId])}`
    const prior = submissions.get(requestId)
    if (prior && prior.text !== params.text) throw failure('Submission ID was reused with different text', 409)
    if (prior) return prior.promise
    reserveReceipt(submissions)
    const operation = async () => {
      const result = await call('prompt', { sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: params.text }] }, signal)
      if (result.accepted !== true) throw failure('DSH did not accept the prompt', 502, -32000)
      // The DSH acknowledgement is durable queue admission. Only advance its
      // status when follow has observed this exact request, never another turn.
      const observed = subscription?.admissions.get(requestId)
      const cursor = Math.max(subscription ? subscription.cursor + 1 : (item?.projections?.asOfSeq ?? -1) + 1, observed?.cursor ?? 0)
      return queueReceipt({ profile, sessionId, id: requestId, cursor, authorityEpoch, status: observed?.status ?? 'queued' })
    }
    const record = { text: params.text, promise: operation() }
    submissions.set(requestId, record)
    record.promise.catch(() => { if (submissions.get(requestId) === record) submissions.delete(requestId) })
    record.promise.then(() => { record.settled = true }, () => {})
    return record.promise
  }

  async function archiveSession(sessionId, args) {
    const { body, device, profile, signal } = args
    const { archived, expected_revision: expectedRevision, expected_generation: expectedGeneration, request_id: requestId } = body
    if (typeof archived !== 'boolean' || Object.keys(body).some(key => !ARCHIVE_FIELDS.has(key))) throw failure('Invalid archive request')
    if (requestId !== undefined) requiredString(requestId, 'request_id')
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw failure('Invalid expected revision')
    if (expectedGeneration !== undefined && expectedGeneration !== EXECUTION_GENERATION) throw archiveConflict('stale_generation')
    await find(sessionId, args)

    const key = requestId === undefined ? undefined : hash(['archive', profile, sessionId, device.id, requestId])
    const prior = mutations.get(key)
    if (prior) {
      if (prior.archived !== archived) throw failure('Archive request ID was reused with a different state', 409)
      return prior.promise
    }
    if (key !== undefined) reserveReceipt(mutations)
    const operation = async () => {
      const { cursor } = await call('state', { sessionId }, signal)
      const revision = cursor + 1
      if (expectedRevision !== undefined && expectedRevision !== revision) throw archiveConflict('revision_conflict')
      try {
        // Use the same durable registry mutation and activity check as DSH Web.
        await dsh.call('workspace', archived ? 'archiveSession' : 'unarchiveSession', { request: { sessionId } }, signal)
      } catch (error) {
        if (error?.code === 'workspace/session-active') throw archiveConflict('session_busy')
        if (error?.code === 'session/not-found') throw failure('Session not found', 404, -32004)
        throw error
      }
      return { ok: true, archived, session_id: sessionId, revision, execution_generation: EXECUTION_GENERATION }
    }
    const promise = operation()
    if (key !== undefined) {
      const record = { archived, promise }
      mutations.set(key, record)
      promise.then(() => { record.settled = true }, () => { if (mutations.get(key) === record) mutations.delete(key) })
    }
    return promise
  }

  async function http(args) {
    const { profile, method, path, query, body, signal } = args
    if (method === 'GET' && path === '/api/sessions') {
      const includeHidden = ['true', '1'].includes(getQuery(query, 'include_hidden'))
      const wanted = archiveFilter(getQuery(query, 'archived') ?? undefined)
      const items = (await list(args)).filter(item => wanted(item) && (includeHidden || item.sessionId !== canonicalSessionId(profile)))
      const limit = integer(getQuery(query, 'limit'), 50, 500, 1)
      const offset = integer(getQuery(query, 'offset'), 0, Number.MAX_SAFE_INTEGER)
      const sessions = items.slice(offset, offset + limit).map(item => summaryRow(item, profile))
      return { limit, offset, sessions, storage: {}, total: items.length }
    }
    const match = /^\/api\/sessions\/([^/]+)(?:\/(messages|mutation-snapshot))?$/.exec(path)
    if (!match || ['search', 'sidebar'].includes(match[1])) return undefined
    const archiveWrite = method === 'PATCH' && !match[2] && body && Object.hasOwn(body, 'archived')
    if (method !== 'GET' && !archiveWrite) return undefined
    let sessionId
    try { sessionId = decodeURIComponent(match[1]) } catch { throw failure('Invalid SessionId') }
    if (archiveWrite) return archiveSession(sessionId, args)
    const item = await find(sessionId, args)
    if (!match[2]) return summaryRow(item, profile, true)
    if (match[2] === 'mutation-snapshot') {
      const { cursor } = await call('state', { sessionId }, signal)
      return { exists: true, runtime_generation: EXECUTION_GENERATION, runtime_revision: cursor + 1, session_id: sessionId }
    }
    const limit = integer(getQuery(query, 'limit'), 100, 500, 1)
    const offset = integer(getQuery(query, 'offset'), 0, Number.MAX_SAFE_INTEGER)
    const order = getQuery(query, 'order') ?? 'latest'
    if (!['asc', 'desc', 'oldest', 'newest', 'latest'].includes(order)) throw failure('Invalid message order')
    const messages = await messageWindow(sessionId, signal, { limit, offset, order })
    return { messages, pagination: { limit, offset, order, returned: messages.length }, profile, session_id: sessionId }
  }

  async function sessionUsage(item, signal) {
    const projection = await call('projections', { sessionId: item.sessionId }, signal)
    const values = projection?.values ?? item.projections?.values ?? {}
    const result = { credits_lines: [] }
    const model = values.modelSelection?.next?.model
    if (typeof model === 'string') result.model = model
    const usage = values.tokenUsage
    if (usage) {
      // DSH's four cumulative usage buckets are disjoint; output already includes reasoning.
      const { uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = usage
      const input = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
      Object.assign(result, { input, output: outputTokens, total: input + outputTokens,
        cache_read: cacheReadTokens, cache_write: cacheWriteTokens })
    }
    const pressure = values.contextPressure
    const used = pressure?.projectedTokens ?? pressure?.pressureTokens
    const capacity = pressure?.contextWindow
    if (Number.isFinite(used)) {
      result.context_used = Math.round(used)
      result.context_estimated = pressure.projectedTokens !== undefined
    }
    if (Number.isFinite(capacity) && capacity > 0) {
      result.context_max = Math.round(capacity)
      if (Number.isFinite(used)) result.context_percent = Math.round(100 * used / capacity)
    }
    return result
  }

  async function sessionStats(item, signal) {
    // Authority-mode Hermes translates its session.usage call to session.stats
    // and normalizes this flat token-counter representation on the Client.
    const usage = await sessionUsage(item, signal)
    return Object.fromEntries(Object.entries({
      model: usage.model,
      input_tokens: usage.input,
      output_tokens: usage.output,
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.total,
      cache_read_tokens: usage.cache_read,
      cache_write_tokens: usage.cache_write,
      context_tokens: usage.context_used,
      context_length: usage.context_max,
      context_estimated: usage.context_estimated,
      credits_lines: usage.credits_lines,
    }).filter(([, value]) => value !== undefined))
  }

  async function rpc(input) {
    const args = { ...input, params: input.params ?? {} }
    const { method, params, profile, signal, connection } = args
    if (['commands.catalog', 'complete.slash', 'command.dispatch', 'slash.exec', 'session.compress'].includes(method)) return slashCommand(args)
    if (method === 'session.mutate' && params.operation === 'compress') return compactMutation(args)
    if (method === 'session.mutate' && params.operation === 'branch') return branchMutation(args)
    if (method === 'session.create') return create(args)
    // Hermes delegation is a separate profile-level service. This adapter has
    // no Hermes-managed delegates, and native DSH subagents have their own API.
    if (method === 'delegation.status') return { active: [], paused: [], max_spawn_depth: 0, max_concurrent_children: 0 }
    if (method === 'session.list' || method === 'session.active_list') {
      const items = await list(args)
      const wanted = archiveFilter(method === 'session.list' ? params.archived : undefined)
      const sessions = items.filter(item => wanted(item) && (method === 'session.list'
        ? params.include_hidden === true || item.sessionId !== canonicalSessionId(profile)
        : item.agentAvailable || item.running)).map(item => {
        const row = summaryRow(item, profile)
        return { ...row, current: false, model: row.model ?? '', title: row.title ?? '',
          message_count: row.message_count ?? 0, session_key: item.sessionId, status: item.running ? 'streaming' : 'idle' }
      })
      return { sessions }
    }
    const supported = [...SESSION_RESUME_METHODS, 'session.detach', 'session.history', 'session.events.since',
      'session.interrupt', 'session.title', 'session.cwd.set', 'prompt.submit',
      'process.list', 'session.usage', 'session.stats', 'rollback.list', 'session.control.read']
    if (!supported.includes(method)) return undefined
    const sessionId = requiredString(params.session_id, 'session_id')
    const candidate = connection && subscriptions.get(keyFor(connection, sessionId, profile))
    const subscription = candidate?.connection === connection && candidate?.interactionArgs.device?.id === args.device?.id ? candidate : undefined
    if (method === 'prompt.submit' && subscription?.ready && !subscription.signal.aborted) {
      if (restricted(args)) await authorize(sessionId, args)
      return submit(args, sessionId, subscription)
    }
    const item = await find(sessionId, args)
    if (SESSION_RESUME_METHODS.includes(method)) return attach({ ...args, sessionId }, item)
    switch (method) {
      case 'process.list': {
        const jobs = await dsh.listProcesses?.(sessionId, signal) ?? []
        return { processes: jobs.map(job => ({ session_id: job.jobId, command: job.label, status: job.status,
          ...(job.exitCode !== undefined ? { exit_code: job.exitCode } : {}),
          ...(job.outputTail !== undefined ? { output_tail: job.outputTail } : {}) })) }
      }
      case 'session.usage':
        return sessionUsage(item, signal)
      case 'session.stats':
        return sessionStats(item, signal)
      case 'rollback.list':
        // DSH checkpoints flush persistence. They are not user-restorable Hermes checkpoints.
        return { enabled: false, checkpoints: [] }
      case 'session.control.read':
        // The mobile goal/loop/heartbeat control protocol is not backed by DSH's goal domain.
        return { control: { goal: null, loop: null, heartbeat: null,
          revision: String(item.projections?.asOfSeq ?? 0), updated_at: seconds(item.updatedAt) ?? 0 } }
      case 'session.detach':
        if (subscription && (!params.subscription_id || params.subscription_id === subscription.id)) stop(subscription)
        return { detached: true, session_id: sessionId }
      case 'session.history': {
        const limit = integer(params.limit, PAGE_SIZE, 500, 1)
        const offset = integer(params.offset, 0, Number.MAX_SAFE_INTEGER)
        const rows = await messageWindow(sessionId, signal, { limit, offset, order: 'latest' })
        return { count: rows.length, messages: canonicalMessages(rows) }
      }
      case 'session.events.since': {
        const last = integer(params.last_sequence ?? params.last_seen, 0, Number.MAX_SAFE_INTEGER)
        const epoch = subscription?.epoch ?? randomUUID()
        const latest = subscription?.seq ?? 0
        const snapshotRequired = !subscription || subscription.ended || params.replay_epoch !== epoch || last > latest ||
          (subscription.replay.length > 0 && last < subscription.replay[0].seq - 1)
        const events = snapshotRequired ? [] : subscription.replay.filter(event => event.seq > last)
        return { events, count: events.length, latest_seq: latest, epoch, replay_epoch: epoch,
          truncated: snapshotRequired, snapshot_required: snapshotRequired, open_requests: [] }
      }
      case 'prompt.submit':
        return submit(args, sessionId, undefined, item)
      case 'session.interrupt':
        await call('cancel', { sessionId }, signal)
        return { status: 'interrupted', interrupted: true }
      case 'session.title': {
        const result = await call('rename', { sessionId, title: requiredString(params.title, 'title') }, signal)
        return { title: result.title, session_key: sessionId }
      }
      case 'session.cwd.set': {
        const location = await workspace.resolveCwd(requiredString(params.cwd, 'cwd'), args, { sessionId })
        if (!dsh.setCwd) throw failure('Working directory changes are unavailable', 501, -32601)
        const cwd = await dsh.setCwd(sessionId, location.cwd ?? location, signal)
        return { cwd: typeof cwd === 'string' ? cwd : cwd.cwd, stored_session_id: sessionId }
      }
    }
  }

  async function close() {
    closed = true
    const active = [...subscriptions.values()]
    active.forEach(stop)
    await Promise.allSettled(active.map(subscription => subscription.done))
    creations.clear()
    submissions.clear()
    mutations.clear()
  }

  return { http, rpc, close, canonicalSession }
}
