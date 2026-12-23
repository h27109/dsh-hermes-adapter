const refName = /^[A-Za-z_][A-Za-z0-9_]*$/u
const listableApis = new Set(['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'])

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status })
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function at(value, path) {
  for (const part of path) {
    if (!record(value) || !Object.hasOwn(value, part)) return undefined
    value = value[part]
  }
  return value
}

function derivedRef(provider) {
  return `${provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`
}

function apiKey(body) {
  const value = typeof body?.value === 'string' ? body.value.trim() : ''
  // Match the DSH Web Models editor's API-key input rules. The value is never
  // reflected in an error, a provider row, or a validation result.
  if (!value || value.length > 16384 || !/^[\x21-\x7E]+$/u.test(value) || /^[A-Z][A-Z0-9_]*=[^=]/u.test(value)
    || (['"', "'", '`'].includes(value[0]) && value.length > 1 && value.endsWith(value[0]))) {
    throw failure('Paste a non-empty API key without quotes or an environment assignment')
  }
  if (body.api_key != null && body.api_key !== value && body.api_key !== body.value) throw failure('Conflicting API key fields')
  return value
}

function credentialRows(entries, refs) {
  return Object.fromEntries([...entries].map(([ref, routes]) => {
    const shared = routes.length > 1
    const scope = shared ? `Shared API key for ${routes.map(route => route.provider).join(', ')}. Changes affect all of these providers.` : `API key for ${routes[0].provider}.`
    const effective = routes.some(route => route.linked ? refs[ref]?.configured === true
      : route.nativeRefs.some(name => refs[name]?.configured === true))
    const description = effective && refs[ref]?.source && refs[ref].source !== 'file'
      ? `${scope} The environment supplies this credential. A saved key overrides it.` : scope
    const label = route => `${route.name}${shared ? ' (shared key)' : ''}`
    return [ref, {
      advanced: false, category: 'provider', channel_managed: false, custom: false,
      description, is_password: true, is_set: effective, provider: routes[0].provider,
      provider_label: label(routes[0]), provider_primary: true,
      ...(shared ? { provider_profiles: routes.map(route => ({ provider: route.provider, provider_label: label(route),
        primary: true, description, url: null })) } : {}),
      redacted_value: effective ? '••••••••' : null, tools: [], url: null,
    }]
  }))
}

function externalAccount(provider, name, configured) {
  return {
    id: provider, name, flow: 'external', cli_command: 'Manage this sign-in in DSH Web Settings.',
    disconnectable: false, disconnect_command: null,
    disconnect_hint: configured ? 'Manage this sign-in in DSH Web Settings.' : null,
    docs_url: '', status: { logged_in: configured, configured,
      ...(configured ? { source_label: 'Credential stored in DSH' } : {}) },
  }
}

export function createProviders({ dsh, logger, blockedRefs = [] }) {
  const excluded = new Set(blockedRefs)
  const allowedRef = ref => typeof ref === 'string' && refName.test(ref) && !excluded.has(ref)
  let writes = Promise.resolve()

  async function describe(refs, signal) {
    const result = Object.create(null)
    const names = [...new Set(refs)].filter(allowedRef)
    // DSH credentials.describe bounds the size of one batch.
    for (let i = 0; i < names.length; i += 64) {
      const batch = names.slice(i, i + 64)
      const response = await dsh.call('credentials', 'describe', { refs: batch }, signal)
      for (const ref of batch) {
        if (record(response) && Object.hasOwn(response, ref) && record(response[ref])) result[ref] = response[ref]
      }
    }
    return result
  }

  async function directory(signal) {
    const [registered, entries, settings] = await Promise.all([
      dsh.call('llm', 'listProviders', {}, signal),
      dsh.call('llm', 'listConfigurableProviders', {}, signal),
      dsh.call('settings', 'describe', {}, signal),
    ])
    const live = new Map(registered.map(entry => [entry.id, entry]))
    const namespaces = new Map(settings.namespaces.map(namespace => [namespace.ns, namespace]))
    return { live, entries, settings, namespaces }
  }

  async function snapshot(signal) {
    const { live, entries, settings, namespaces } = await directory(signal)
    const candidates = []
    for (const entry of entries) {
      const { provider, settingsNs, settingsPath } = entry
      const ns = namespaces.get(settingsNs)
      if (!ns || !Array.isArray(settingsPath) || typeof provider !== 'string') continue
      // Only the DSH Models page's provider families own these settings
      // addresses. A hand-declared route still has to exist in the profile.
      const pi = settingsPath.length === 2 && settingsPath[0] === 'providers' && settingsPath[1] === provider
      const deepseek = settingsPath.length === 0 && provider === 'deepseek-official'
      if (!pi && !deepseek) continue
      const profile = at(ns.value, settingsPath)
      if (!record(profile) || (deepseek && !live.has(provider))) continue
      const explicit = profile.apiKeyEnv
      if (explicit != null && !allowedRef(explicit)) continue
      const nativeRefs = pi ? (entry.nativeAuth?.env ?? []).filter(ref => allowedRef(ref) && /(?:_API_KEY|_TOKEN|_KEY)$/u.test(ref)
        && !/oauth/iu.test(ref) && !entry.baseURLEnv?.includes(ref)) : []
      // Native-authentication-only routes have no API-key editor in DSH Web.
      if (pi && explicit == null && entry.nativeAuth && nativeRefs.length === 0) continue
      const ref = explicit ?? (deepseek ? 'DEEPSEEK_API_KEY' : derivedRef(provider))
      if (!allowedRef(ref)) continue
      candidates.push({ provider, name: live.get(provider)?.name ?? entry.displayName ?? provider,
        ref, linked: explicit != null || deepseek, nativeRefs, pi, declared: entry.declared === true,
        profile, ns, settingsPath, writable: settings.writable === true })
    }
    const groups = new Map()
    for (const route of candidates) {
      if (!groups.has(route.ref)) groups.set(route.ref, [])
      groups.get(route.ref).push(route)
    }
    for (const [ref, routes] of groups) {
      // Two derived names may collide (e.g. a-b and a_b). Existing explicit
      // references intentionally share a credential; a new implicit route
      // must not overwrite or acquire another route's credential by accident.
      const linked = routes.filter(route => route.linked)
      if (linked.length) groups.set(ref, linked)
      else if (routes.length > 1) groups.delete(ref)
    }
    const refs = await describe([...groups].flatMap(([ref, routes]) => [ref, ...routes.flatMap(route => route.nativeRefs)]), signal)
    return { groups, refs }
  }

  async function target(body, signal) {
    if (!record(body) || !allowedRef(body.key)) throw failure('Unknown provider credential', 404)
    const { groups, refs } = await snapshot(signal)
    const routes = groups.get(body.key)
    if (!routes) throw failure('Unknown provider credential', 404)
    const info = refs[body.key]
    if (!info || info.writable !== true) throw failure('This provider credential cannot be managed from this profile', 403)
    return { ref: body.key, routes, info, refs }
  }

  async function verify(body, signal) {
    const { routes } = await target(body, signal)
    const key = apiKey(body)
    // DSH pi-ai discovery uses a bundled catalog for installed providers, so
    // a catalog read cannot validate a new credential. Only actual configured
    // custom routes using a supported network listing can be interrogated.
    const probes = routes.map(async route => {
      const { baseURL, api } = route.profile
      if (!route.pi || !route.declared || typeof baseURL !== 'string' || !listableApis.has(api)) return 'unverified'
      let url
      try { url = new URL(baseURL) } catch { return 'unverified' }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return 'unverified'
      try {
        const timeout = AbortSignal.timeout(6500)
        await dsh.call('llm', 'discoverModels', { settingsNs: route.ns.ns,
          request: { provider: route.provider, baseURL, api, apiKey: key } }, signal ? AbortSignal.any([signal, timeout]) : timeout)
        return 'accepted'
      } catch (error) {
        signal?.throwIfAborted()
        // Discovery refusal text can contain an endpoint or request details.
        // Classify the installed adapter's known auth rejection, then discard it.
        return /\banswered (401|403)\b/u.test(error?.message ?? '') ? 'rejected' : 'unverified'
      }
    })
    const results = await Promise.all(probes)
    if (results.includes('rejected')) return { ok: false, reachable: true, message: 'A provider rejected the model-listing request. Check the API key.' }
    if (results.every(result => result === 'accepted')) {
      return { ok: true, reachable: true, message: 'Provider model-listing requests accepted. Inference has not been tested.' }
    }
    return { ok: false, reachable: false, message: 'The API key could not be verified against every configured provider. You can store it and test a conversation in DSH.' }
  }

  async function save(body, signal) {
    const { ref, routes, info } = await target(body, signal)
    const value = apiKey(body)
    const route = routes[0]
    let binding
    if (!route.linked) {
      if (!route.writable || !Number.isInteger(route.ns.revision)) throw failure('Provider settings are read-only', 403)
      // A derived name with an unrelated pre-existing value is ambiguous.
      // The DSH Web editor can explicitly adopt such a reference.
      if (info.configured && !route.nativeRefs.includes(ref)) throw failure('The derived credential reference is already in use. Manage this provider in DSH Web.', 409)
      const path = [...route.settingsPath, 'apiKeyEnv']
      try {
        const view = await dsh.call('settings', 'mutate', { ns: route.ns.ns,
          ops: [{ op: 'set', path, value: ref }], expectedRevision: route.ns.revision }, signal)
        if (at(view?.value, path) !== ref || !Number.isInteger(view.revision)) {
          throw failure('DSH did not confirm the provider credential reference', 502)
        }
        binding = { path, revision: view.revision }
      } catch (error) {
        signal?.throwIfAborted()
        throw failure(error?.code === 'settings/conflict' ? 'Provider settings changed. Refresh and try again.' : 'DSH could not save the provider credential reference', 409)
      }
    }
    try {
      await dsh.call('credentials', 'set', { ref, value }, signal)
    } catch {
      if (binding) {
        // A failed credential stage may have committed before the response was
        // lost. Undo only a confirmed empty reference at our exact revision;
        // concurrent Web changes and credentials we cannot observe are retained.
        try {
          const observed = (await describe([ref]))[ref]
          if (observed?.configured === false) {
            await dsh.call('settings', 'mutate', { ns: route.ns.ns,
              ops: [{ op: 'unset', path: binding.path }], expectedRevision: binding.revision })
            binding = undefined
          }
        } catch { logger?.warn?.('Hermes provider credential binding could not be rolled back') }
      }
      throw failure(binding ? 'DSH could not confirm the credential save. Its provider reference may have changed; refresh settings.'
        : 'DSH could not confirm the provider credential save', 502)
    }
    return { key: ref, ok: true, config_updates: [] }
  }

  async function remove(body, signal) {
    const { ref, routes, info, refs } = await target(body, signal)
    const affected = routes.map(route => route.provider)
    if (routes.some(route => !route.linked && route.nativeRefs.some(name => name !== ref && refs[name]?.configured))) {
      throw failure('This provider uses a native credential fallback. Manage it in DSH Web or on the host.', 409)
    }
    if (info.configured && !routes.every(route => route.linked || route.nativeRefs.includes(ref))) {
      throw failure('This reference is not bound to the provider. Manage it in DSH Web.', 409)
    }
    if (info.configured && info.source && info.source !== 'file') {
      throw failure('This credential is supplied by the environment. Remove it on the DSH host.', 409)
    }
    if (info.configured) {
      try { await dsh.call('credentials', 'unset', { ref }, signal) }
      catch {
        signal?.throwIfAborted()
        throw failure('DSH could not confirm removal of the provider credential', 502)
      }
      const current = (await describe([ref], signal))[ref]
      if (current?.configured !== false) throw failure('DSH removed the stored credential but a fallback may still be configured. Refresh settings or check the DSH host.', 409)
    }
    // Keep explicit settings references in place. Clearing the value must not
    // reroute authentication to ambient accounts or change any model settings.
    return { key: ref, ok: true, found: info.configured === true, removed: info.configured === true,
      config_scrubbed: [], pool_pruned: [], providers: affected }
  }

  async function oauth(signal) {
    const { live, entries, namespaces } = await directory(signal)
    const providers = []
    if (live.has('deepseek-account')) {
      const state = await dsh.call('account', 'getState', {}, signal)
      if (['credential-stored', 'signed-out'].includes(state?.status)) {
        providers.push(externalAccount('deepseek-account', live.get('deepseek-account').name ?? 'DeepSeek Account', state.status === 'credential-stored'))
      }
    }
    if (dsh.listAuthorizations && dsh.describeCredentialRecord) {
      const authorizations = await dsh.listAuthorizations()
      for (const entry of entries) {
        const { provider, settingsPath, settingsNs } = entry
        if (!Array.isArray(settingsPath) || settingsPath.length !== 2 || settingsPath[0] !== 'providers'
          || settingsPath[1] !== provider || !record(at(namespaces.get(settingsNs)?.value, settingsPath))) continue
        const key = `llm-pi-ai/${provider}`
        const flow = authorizations.find(flow => flow.key === key && flow.methods.some(method => method.id === 'oauth'))
        if (!flow) continue
        const status = await dsh.describeCredentialRecord(key, signal)
        if (status?.configured && status.kind !== 'grant') continue
        if (typeof status?.configured !== 'boolean') continue
        providers.push(externalAccount(provider, live.get(provider)?.name ?? entry.displayName ?? provider, status.configured))
      }
    }
    return { providers }
  }

  async function http({ method, path, body, device, signal }) {
    if (method === 'GET' && path === '/api/env') {
      const { groups, refs } = await snapshot(signal)
      return credentialRows(groups, refs)
    }
    if (method === 'GET' && path === '/api/providers/oauth') return oauth(signal)
    if (method === 'POST' && path === '/api/env/reveal') throw failure('Provider credentials cannot be revealed through this API', 403)
    const oauthAction = (method === 'POST' && /^\/api\/providers\/oauth\/[^/]+\/start$/u.test(path))
      || (method === 'GET' && /^\/api\/providers\/oauth\/[^/]+\/poll\/[^/]+$/u.test(path))
      || (method === 'DELETE' && /^\/api\/providers\/oauth\/(?:sessions\/)?[^/]+$/u.test(path))
    const validation = method === 'POST' && path === '/api/providers/validate'
    const mutation = ['PUT', 'DELETE'].includes(method) && path === '/api/env'
    if (!oauthAction && !validation && !mutation) return undefined
    if (device?.modelManagement !== true) throw failure('This device cannot manage provider credentials', 403)
    if (oauthAction) throw failure('Provider sign-in and disconnection are managed in DSH Web', 501)
    if (validation) return verify(body, signal)
    const operation = writes.then(() => {
      signal?.throwIfAborted()
      return method === 'PUT' ? save(body, signal) : remove(body, signal)
    })
    writes = operation.catch(() => {})
    return operation
  }

  return { http }
}
