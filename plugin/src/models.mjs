const modelReads = new Set(['/api/model/info', '/api/model/auxiliary', '/api/model/recommended-default'])
const maxMutationReceipts = 4096

function failure(message, status = 400, rpcCode = -32602) {
  return Object.assign(new Error(message), { status, rpcCode })
}

function requirePermission(allowed) {
  if (allowed !== true) throw failure('Device is not authorized for this operation', 403, -32003)
}

function requireProfile(profile, device, ...requestedProfiles) {
  if (device?.profiles && !device.profiles.includes(profile)) requirePermission(false)
  if (requestedProfiles.some(requested => requested != null && requested !== profile)) {
    throw failure('Invalid or conflicting profile')
  }
}

function requiredString(value, name) {
  if (typeof value !== 'string' || value.length > 1024 || !value.trim()) throw failure(`${name} is required`)
  return value
}

function catalogModel(catalog, { provider, model }) {
  return catalog.groups.find(group => group.id === provider)?.models.find(option => option.id === model)
}

// The APK sends `none` for Off. Some DSH routes name their equivalent effort `off`.
function disabledReasoning(effort) { return effort === 'none' || effort === 'off' }
function nativeReasoning(effort) { return disabledReasoning(effort) ? 'none' : effort }

function modelSelection(catalog, { provider, model, reasoningEffort }) {
  const option = catalogModel(catalog, { provider, model })
  if (!option) throw failure('Unknown or unavailable model for this provider')
  if (reasoningEffort == null) return { provider, model }
  const efforts = option.reasoning?.efforts ?? []
  const matched = efforts.find(effort => effort.id === reasoningEffort)
    ?? (disabledReasoning(reasoningEffort) ? efforts.find(effort => disabledReasoning(effort.id)) : undefined)
  if (!matched) throw failure('This model does not support that reasoning effort')
  return { provider, model, reasoningEffort: matched.id }
}

function sessionModelCommand(value) {
  // This is the native config.set grammar. Resolve the two identifiers as data.
  const match = /^(\S+) --provider (\S+) --session$/.exec(requiredString(value, 'value'))
  if (!match || match[1].startsWith('-') || match[2].startsWith('-')) {
    throw failure('Expected a session model and its provider')
  }
  return { model: match[1], provider: match[2] }
}

function selectedModel(selection) {
  return { model: selection.model, provider: selection.provider }
}

/** Serve native Hermes model pickers using the DSH model and Session owners. */
export function createModels({ dsh, authorizeSession, logger, executionGeneration = 1 }) {
  const pending = new Map()
  const receipts = new Map()
  const catalog = signal => dsh.call('session', 'modelCatalog', {}, signal)

  async function readCursor(sessionId, signal) {
    const state = await dsh.call('session', 'state', { request: { sessionId } }, signal)
    if (!Number.isSafeInteger(state?.cursor) || state.cursor < -1) {
      throw failure('Session cursor is unavailable', 503, -32000)
    }
    return state.cursor
  }

  async function findSession(id, signal) {
    const session = dsh.lookupSession ? await dsh.lookupSession(id, signal)
      : (await dsh.call('session', 'list', { _request: {} }, signal)).items.find(item => item.sessionId === id)
    if (!session || session.origin === 'subagent') throw failure('Session not found', 404, -32004)
    return session
  }

  async function withSessionMutation(sessionId, mutate) {
    const previous = pending.get(sessionId)
    const current = previous ? previous.catch(() => {}).then(mutate) : mutate()
    pending.set(sessionId, current)
    try {
      return await current
    } finally {
      if (pending.get(sessionId) === current) pending.delete(sessionId)
    }
  }

  async function currentRoute(sessionId, signal) {
    if (sessionId != null) requiredString(sessionId, 'session_id')
    const [models, session] = await Promise.all([
      catalog(signal), sessionId == null ? undefined : findSession(sessionId, signal),
    ])
    const selection = session?.projections?.values?.modelSelection?.next ?? models.default
    return { models, selection }
  }

  async function changeSessionModel({ params, signal }) {
    const sessionId = requiredString(params.session_id, 'session_id')
    if (params.scope != null && params.scope !== 'session') throw failure('Expected session scope')
    if (params.confirm_expensive_model != null && typeof params.confirm_expensive_model !== 'boolean') {
      throw failure('Invalid confirmation flag')
    }
    const key = params.key
    const route = key === 'model' ? sessionModelCommand(params.value) : undefined
    const reasoningEffort = key === 'reasoning' ? requiredString(params.value, 'value') : undefined
    if (!dsh.selectSessionModel) throw failure('Session model changes are unavailable on this backend', 501, -32000)
    return withSessionMutation(sessionId, async () => {
      signal?.throwIfAborted()
      const { models, selection: current } = await currentRoute(sessionId, signal)
      const selection = modelSelection(models, route ?? { ...current, reasoningEffort })
      const accepted = await dsh.selectSessionModel(sessionId, selection, signal)
      return {
        key, scope: 'session',
        value: key === 'model' ? accepted.model : nativeReasoning(accepted.reasoningEffort),
        info: {
          ...selectedModel(accepted),
          ...(accepted.reasoningEffort != null ? { reasoning_effort: nativeReasoning(accepted.reasoningEffort) } : {}),
        },
      }
    })
  }

  async function modelMutation({ params, device, profile, signal }) {
    const sessionId = requiredString(params.session_id, 'session_id')
    const requestId = requiredString(params.request_id, 'request_id')
    if (params.expected_generation !== executionGeneration) throw failure('Execution generation changed', 409)
    if (!Number.isSafeInteger(params.expected_revision) || params.expected_revision < 0) throw failure('Invalid expected revision')
    const { payload } = params
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || Object.keys(payload).some(key => key !== 'provider' && key !== 'model')) {
      throw failure('Invalid model mutation payload')
    }
    const provider = requiredString(payload.provider, 'provider')
    const model = requiredString(payload.model, 'model')
    if (!dsh.selectSessionModel) throw failure('Session model changes are unavailable on this backend', 501, -32000)

    const key = JSON.stringify([profile, sessionId, requiredString(device.id, 'device id'), requestId])
    const fingerprint = JSON.stringify([provider, model])
    let receipt = receipts.get(key)
    if (receipt && receipt.fingerprint !== fingerprint) throw failure('Request ID was already used for a different model', 409)
    if (receipt?.promise) return receipt.promise
    if (!receipt) {
      if (receipts.size >= maxMutationReceipts) {
        for (const [oldKey, entry] of receipts) {
          if (!entry.complete) continue
          receipts.delete(oldKey)
          break
        }
        if (receipts.size >= maxMutationReceipts) throw failure('Too many pending model changes', 503, -32000)
      }
      receipt = { fingerprint }
      receipts.set(key, receipt)
    }
    receipt.promise = withSessionMutation(sessionId, async () => {
      signal?.throwIfAborted()
      if (!receipt.accepted) {
        await findSession(sessionId, signal)
        receipt.before = await readCursor(sessionId, signal)
        // The APK can retain an older snapshot revision between turns.
        if (params.expected_revision > receipt.before + 1) throw failure('Session revision changed', 409)
        const selection = modelSelection(await catalog(signal), { provider, model })
        receipt.accepted = await dsh.selectSessionModel(sessionId, selection, signal)
      }
      // If this read fails after the selection commits, a retry resumes at the receipt.
      const after = await readCursor(sessionId, signal)
      receipt.complete = true
      return {
        status: 'ok', ...selectedModel(receipt.accepted), session_id: sessionId, target_session_id: sessionId,
        request_id: requestId, revision: Math.max(receipt.before, after) + 1, execution_generation: executionGeneration,
      }
    })
    try {
      return await receipt.promise
    } catch (error) {
      if (receipt.accepted) receipt.promise = undefined
      else receipts.delete(key)
      throw error
    }
  }

  async function rpc({ method, params = {}, device, profile, signal }) {
    const modelWrite = method === 'session.mutate' && params?.operation === 'model'
    const configWrite = method === 'config.set' && (params?.key === 'model' || params?.key === 'reasoning')
    const isReasoning = method === 'config.get' && params?.key === 'reasoning'
    if (!modelWrite && !configWrite && method !== 'model.options' && !isReasoning) return undefined
    requireProfile(profile, device, params?.profile)
    if (modelWrite || configWrite) requirePermission(device?.approvals)
    if (device?.workspaceIds !== undefined && params?.session_id != null
      && !await authorizeSession?.(requiredString(params.session_id, 'session_id'), { device, profile, signal })) {
      throw failure('Session not found', 404, -32004)
    }
    if (modelWrite) return modelMutation({ params, device, profile, signal })
    if (configWrite) return changeSessionModel({ params, signal })
    const { models, selection } = await currentRoute(params?.session_id, signal)
    if (isReasoning) {
      const effort = selection.reasoningEffort ?? catalogModel(models, selection)?.reasoning?.defaultEffort
      return effort == null ? {} : { value: nativeReasoning(effort) }
    }
    return {
      ...selectedModel(selection),
      providers: models.groups.map(group => ({
        slug: group.id, name: group.name, authenticated: true, is_current: group.id === selection.provider,
        models: group.models.map(model => model.id), total_models: group.models.length,
        capabilities: Object.fromEntries(group.models.map(model => [model.id, {
          fast: false,
          reasoning: Boolean(model.reasoning?.efforts.length),
          can_disable_reasoning: Boolean(model.reasoning?.efforts.some(effort => disabledReasoning(effort.id))),
        }])),
      })),
    }
  }

  async function modelInfo(models, selection, signal) {
    const model = catalogModel(models, selection)
    let details
    if (selection.provider && selection.model && dsh.describeModel) {
      try {
        details = await dsh.describeModel(selection.provider, selection.model, signal)
      } catch {
        signal?.throwIfAborted()
        logger?.warn?.('Hermes model metadata unavailable')
      }
    }
    const context = details?.context?.contextWindow
    const reasoning = details?.reasoning ?? model?.reasoning
    return {
      ...selectedModel(selection),
      auto_context_length: context ?? 0, config_context_length: 0, effective_context_length: context ?? 0,
      capabilities: {
        ...(context != null ? { context_window: context } : {}),
        ...(details || model ? { supports_reasoning: Boolean(reasoning?.efforts.length) } : {}),
        ...(details?.inputModalities ? { supports_vision: details.inputModalities.includes('image') } : {}),
      },
    }
  }

  async function changeDefault(body, signal) {
    if (body?.scope === 'auxiliary') throw failure('Auxiliary model assignments are unavailable on this backend', 501, -32000)
    if (body?.scope !== 'main' || body.task != null) throw failure('Expected main model scope')
    if (body.api_key != null || body.base_url != null) {
      throw failure('Model assignment requires a configured provider', 400)
    }
    if (body.confirm_expensive_model != null && typeof body.confirm_expensive_model !== 'boolean') {
      throw failure('Invalid confirmation flag')
    }
    if (!dsh.saveDefaultModel) throw failure('Default model changes are unavailable on this backend', 501, -32000)
    const provider = requiredString(body.provider, 'provider')
    const model = requiredString(body.model, 'model')
    const models = await catalog(signal)
    const current = models.default
    const reasoningEffort = Object.hasOwn(body, 'reasoning_effort') ? body.reasoning_effort
      : current.provider === provider && current.model === model ? current.reasoningEffort : undefined
    const selection = modelSelection(models, { provider, model, reasoningEffort })
    const accepted = await dsh.saveDefaultModel(selection, signal)
    return {
      ok: true, scope: 'main', ...selectedModel(accepted),
      ...(accepted.reasoningEffort != null ? { reasoning_effort: nativeReasoning(accepted.reasoningEffort) } : {}),
    }
  }

  async function http({ method, path, query, body, device, profile, signal }) {
    const isRead = method === 'GET' && modelReads.has(path)
    const isWrite = method === 'POST' && path === '/api/model/set'
    const isMoa = path === '/api/model/moa' && (method === 'GET' || method === 'PUT')
    if (!isRead && !isWrite && !isMoa) return undefined
    const queryProfiles = query instanceof URLSearchParams ? query.getAll('profile') : [query?.profile]
    requireProfile(profile, device, ...queryProfiles, body?.profile)
    if (isWrite || method === 'PUT') requirePermission(device?.modelManagement)
    if (isMoa) throw failure('Mixture of Agents is unavailable on this backend', 501, -32000)
    if (isWrite) return changeDefault(body, signal)

    const models = await catalog(signal)
    const selection = models.default
    if (path === '/api/model/info') return modelInfo(models, selection, signal)
    if (path === '/api/model/auxiliary') return { main: selectedModel(selection), tasks: [] }

    const provider = query instanceof URLSearchParams ? query.get('provider') : query?.provider
    if ((!provider || provider === selection.provider) && catalogModel(models, selection)) {
      return { ...selectedModel(selection), free_tier: null }
    }
    const group = models.groups.find(item => (provider == null || provider === item.id) && item.models.length)
    return { model: group?.models[0].id ?? '', provider: group?.id ?? provider ?? '', free_tier: null }
  }

  return { http, rpc }
}
