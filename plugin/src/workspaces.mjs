import { opendir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const httpRoutes = new Set(['/api/chat/workspaces', '/api/profiles/projects/tree', '/api/files'])
const projectMethods = new Set([
  'projects.list', 'projects.tree', 'projects.project_sessions', 'projects.set_active',
  'projects.create', 'projects.update', 'projects.delete', 'complete.path',
])
const unavailablePaths = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])
const rpcCodes = { 400: -32602, 403: -32003, 404: -32004, 409: -32009, 503: -32053 }

function requestError(status, message) {
  return Object.assign(new Error(message), { status, rpcCode: rpcCodes[status] })
}

function absolutePath(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    throw requestError(400, 'An absolute directory path is required')
  }
  return resolve(value)
}

function within(root, path) {
  const difference = relative(root, path)
  return difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference)
}

function nonBlank(value, field) {
  if (typeof value !== 'string' || !value.trim()) throw requestError(400, `${field} is required`)
  return value.trim()
}

function unixSeconds(timestamp) {
  const milliseconds = typeof timestamp === 'number' ? timestamp : Date.parse(timestamp)
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1_000) : 0
}

function projectInfo(workspace) {
  const addedAt = unixSeconds(workspace.createdAt)
  return {
    id: workspace.workspaceId,
    slug: workspace.workspaceId,
    name: workspace.title,
    description: null,
    icon: null,
    color: null,
    board_slug: null,
    primary_path: workspace.path,
    archived: false,
    created_at: addedAt,
    folders: [{ path: workspace.path, label: null, is_primary: true, added_at: addedAt }],
  }
}

function projectNode(workspace, archived) {
  const sessionIds = workspace.sessionIds.filter(id => !archived.has(id))
  return {
    id: workspace.workspaceId,
    label: workspace.title,
    path: workspace.path,
    color: null,
    icon: null,
    isAuto: false,
    isNoProject: false,
    lastActive: unixSeconds(workspace.updatedAt),
    previewSessions: [],
    repos: [],
    sessionCount: sessionIds.length,
    sessionIds,
    totalCostUsd: 0,
    totalTokens: 0,
  }
}

function workspaceGrants(args) {
  const ids = args.device?.workspaceIds
  return ids === undefined ? undefined : new Set(Array.isArray(ids) ? ids : [])
}

function visibleWorkspaces(items, grants) {
  return grants === undefined ? items : items.filter(item => grants.has(item.workspaceId))
}

function mostSpecificRoot(roots, path) {
  let selected
  for (const root of roots) {
    if (!within(root.cwd, path)) continue
    if (!selected || root.cwd.length > selected.cwd.length || (root.cwd.length === selected.cwd.length && !root.allowed)) selected = root
  }
  return selected
}

function fileEntry({ name, cwd }) {
  return { name, path: cwd, is_directory: true, mime_type: null, size: null, mtime: null }
}

function projectRows(workspaceNode, byId, pinned, profile, limit) {
  const rows = []
  for (const id of workspaceNode.sessionIds) {
    if (rows.length >= limit) break
    const summary = byId.get(id)
    if (!summary || summary.origin === 'subagent' || summary.blank) continue
    rows.push({
      id,
      title: summary.projections?.values?.title ?? null,
      last_active: unixSeconds(summary.updatedAt),
      is_active: summary.running,
      cwd: summary.cwd ?? workspaceNode.path,
      pinned: pinned.has(id),
      profile,
    })
  }
  return rows
}

function projectLimit(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function addProjectRows(node, summariesById, pinned, profile, previewLimit, sessionLimit) {
  const rows = projectRows(node, summariesById, pinned, profile, Math.max(previewLimit, sessionLimit))
  node.previewSessions = rows.slice(0, previewLimit)
  if (node.sessionIds.length && sessionLimit > 0) {
    // A DSH workspace is one directory group. The native repo/lane shape does
    // not require claiming that the directory is a Git repository or worktree.
    node.repos = [{
      id: node.id,
      label: node.label,
      path: node.path,
      sessionCount: node.sessionCount,
      groups: [{ id: node.id, label: node.label, path: node.path, isMain: true, isKanban: false, isGit: false, sessions: rows.slice(0, sessionLimit) }],
    }]
  }
  return node
}

export function createWorkspaces({ dsh, roots = [], defaultWorkspace = '', logger }) {
  const configuredPaths = [...new Set(roots.map(absolutePath))]
  const defaultChoice = defaultWorkspace.trim()
  const canonicalConfiguredRoots = new Map()
  const activeProjects = new Map()
  const subscribers = new Map()
  const lifetime = new AbortController()
  let watcher

  function scopedSignal(signal) {
    return signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal
  }

  async function workspaceCall(method, request, signal) {
    try {
      return await dsh.call('workspace', method, { request }, signal)
    } catch (error) {
      const failures = {
        'workspace/invalid-path': [400, 'Workspace path is invalid'],
        'workspace/name-conflict': [409, 'Workspace name is already in use'],
        'workspace/not-found': [404, 'Workspace was not found'],
        'gateway/forbidden': [403, 'Workspace operation is not permitted'],
      }
      if (Object.hasOwn(failures, error?.code)) throw requestError(...failures[error.code])
      throw error
    }
  }

  async function snapshot(signal) {
    signal.throwIfAborted()
    // Read current membership from DSH before deriving path permissions or running mutations.
    for await (const frame of await dsh.stream('workspace', 'follow', {}, signal)) {
      signal.throwIfAborted()
      if (frame.type === 'baseline') return frame.value
      break
    }
    signal.throwIfAborted()
    throw requestError(503, 'DSH workspace registry did not provide a baseline')
  }

  async function sessionMembership(args, grants) {
    if (!grants.size) return new Set()
    const signal = scopedSignal(args.signal)
    try {
      const { items } = await snapshot(signal)
      const ids = new Set()
      for (const item of visibleWorkspaces(items, grants)) {
        if (!Array.isArray(item.sessionIds)) continue
        for (const id of item.sessionIds) if (typeof id === 'string' && id) ids.add(id)
      }
      return ids
    } catch {
      signal.throwIfAborted()
      return new Set()
    }
  }

  async function filterSessions(items, args = {}) {
    const grants = workspaceGrants(args)
    if (grants === undefined || items.length === 0) return items
    const membership = await sessionMembership(args, grants)
    return items.filter(item => membership.has(item?.sessionId))
  }

  async function authorizeSession(sessionId, args = {}) {
    const grants = workspaceGrants(args)
    if (grants === undefined) return true
    scopedSignal(args.signal).throwIfAborted()
    if (typeof dsh.sessionInWorkspaces === 'function') return canDeliverSession(sessionId, args)
    return typeof sessionId === 'string' && (await sessionMembership(args, grants)).has(sessionId)
  }

  function canDeliverSession(sessionId, args = {}) {
    const ids = args.device?.workspaceIds
    if (ids === undefined) return true
    if (!Array.isArray(ids) || !ids.length || typeof sessionId !== 'string' || lifetime.signal.aborted || args.signal?.aborted) return false
    try {
      return dsh.sessionInWorkspaces?.(sessionId, ids) === true
    } catch {
      return false
    }
  }

  async function pathRoots(items, signal, grants) {
    // DSH publishes canonical workspace roots. If a registered root is later
    // replaced by a symlink, it must not acquire permission to its new target.
    const registered = items.map(item => ({ path: item.path, cwd: item.path, workspaceId: item.workspaceId, allowed: grants === undefined || grants.has(item.workspaceId) }))
    if (grants !== undefined) {
      // Keep other registered roots as boundaries, including nested workspaces.
      return { allowed: registered.filter(root => root.allowed), registered }
    }
    const configured = []
    for (const path of configuredPaths) {
      signal.throwIfAborted()
      let cwd = canonicalConfiguredRoots.get(path)
      if (!cwd) {
        try {
          const candidate = await realpath(path)
          if (!(await stat(candidate)).isDirectory()) continue
          cwd = canonicalConfiguredRoots.get(path) ?? candidate
          canonicalConfiguredRoots.set(path, cwd)
        } catch (error) {
          if (unavailablePaths.has(error.code)) continue
          throw error
        }
      }
      configured.push({ path, cwd })
    }
    return { allowed: [...configured, ...registered] }
  }

  async function directory(path, roots, signal) {
    signal.throwIfAborted()
    const spelling = absolutePath(path)
    const candidates = roots.allowed.filter(root => within(root.path, spelling) || within(root.cwd, spelling))
    if (!candidates.length || (roots.registered && !mostSpecificRoot(roots.registered, spelling)?.allowed)) {
      throw requestError(403, 'Directory is outside the allowed workspace roots')
    }

    let cwd
    try {
      cwd = await realpath(path)
    } catch (error) {
      if (unavailablePaths.has(error.code)) throw requestError(404, 'Directory is unavailable')
      throw error
    }
    const root = roots.registered ? mostSpecificRoot(roots.registered, cwd) : candidates.find(candidate => within(candidate.cwd, cwd))
    if (!root || !candidates.includes(root)) throw requestError(403, 'Directory is outside the allowed workspace roots')
    try {
      if (!(await stat(cwd)).isDirectory()) throw requestError(400, 'Path is not a directory')
    } catch (error) {
      if (unavailablePaths.has(error.code)) throw requestError(404, 'Directory is unavailable')
      throw error
    }
    signal.throwIfAborted()
    return { cwd, root: root.cwd }
  }

  function deviceKey({ profile, device }) {
    return device?.id ? JSON.stringify([device.id, profile]) : undefined
  }

  function activeProject(items, args) {
    const key = deviceKey(args)
    const active = items.find(item => item.workspaceId === activeProjects.get(key))
    if (!active) activeProjects.delete(key)
    return active
  }

  function selectProject(id, args) {
    const key = deviceKey(args)
    if (!key) throw requestError(400, 'A device is required to select a project')
    if (id === null) activeProjects.delete(key)
    else activeProjects.set(key, id)
    return { active_id: id }
  }

  async function optionalHome(roots, signal, preferred = roots.allowed) {
    for (const root of preferred) {
      try {
        return await directory(root.cwd, roots, signal)
      } catch (error) {
        if (![400, 403, 404].includes(error.status)) throw error
      }
    }
  }

  async function activeHome(active, roots, signal) {
    if (!active) return undefined
    const root = { path: active.path, cwd: active.path }
    return optionalHome(roots.registered ? roots : { allowed: [root] }, signal, [root])
  }

  async function configuredHome(items, allowedRoots, signal) {
    if (!defaultChoice) return undefined
    if (isAbsolute(defaultChoice)) return directory(defaultChoice, allowedRoots, signal)
    const byId = items.find(item => item.workspaceId === defaultChoice)
    const matches = byId ? [byId] : items.filter(item => item.title === defaultChoice)
    if (matches.length !== 1) {
      throw requestError(404, 'Configured default workspace is missing or ambiguous; configure its ID or directory')
    }
    return directory(matches[0].path, allowedRoots, signal)
  }

  async function homeDirectory(items, roots, signal) {
    try {
      const configured = await configuredHome(items, roots, signal)
      if (configured) return configured
    } catch (error) {
      // A trusted profile's default may be outside this device's grants.
      if (!roots.registered || ![400, 403, 404].includes(error.status)) throw error
    }
    return optionalHome(roots, signal)
  }

  async function resolveDirectory(path, args, items, allowedRoots) {
    if (path != null && path !== '') return directory(path, allowedRoots, args.signal)
    const active = activeProject(items, args)
    const selected = await activeHome(active, allowedRoots, args.signal)
      ?? await homeDirectory(items, allowedRoots, args.signal)
    if (!selected) throw requestError(403, 'No workspace directory is available')
    return selected
  }

  async function resolveConfiguredDefault(signal) {
    if (!defaultChoice) return undefined
    const operation = scopedSignal(signal)
    const { items } = await snapshot(operation)
    const allowedRoots = await pathRoots(items, operation)
    return (await configuredHome(items, allowedRoots, operation)).cwd
  }

  async function resolveCwd(path, args = {}, { forCreation = false, sessionId } = {}) {
    const signal = scopedSignal(args.signal)
    const { items } = await snapshot(signal)
    let grants = workspaceGrants(args)
    if (grants !== undefined && sessionId !== undefined) {
      const membership = visibleWorkspaces(items, grants).filter(item => item.sessionIds.includes(sessionId))
      grants = new Set(membership.map(item => item.workspaceId))
    }
    const visible = visibleWorkspaces(items, grants)
    const allowedRoots = await pathRoots(items, signal, grants)
    const { cwd } = await resolveDirectory(path, { ...args, signal }, visible, allowedRoots)
    const workspaceId = visible.find(item => item.path === cwd)?.workspaceId
    if (grants !== undefined && forCreation && !workspaceId) {
      throw requestError(403, 'Session creation requires an authorized registered workspace directory')
    }
    return workspaceId ? { cwd, workspaceId } : { cwd }
  }

  async function listDirectories(cwd, allowedRoots, signal, prefix = '') {
    const entries = []
    let scanned = 0
    let opened
    try {
      opened = await opendir(cwd)
    } catch (error) {
      if (unavailablePaths.has(error.code)) throw requestError(404, 'Directory is unavailable')
      throw error
    }
    // This endpoint is a directory chooser. It never reads the contents of files.
    for await (const entry of opened) {
      signal.throwIfAborted()
      if (++scanned > 4_000 || entries.length === 500) break
      if (!entry.name.startsWith(prefix) || (!entry.isDirectory() && !entry.isSymbolicLink())) continue
      try {
        const result = await directory(join(cwd, entry.name), allowedRoots, signal)
        entries.push({ name: entry.name, cwd: result.cwd })
      } catch (error) {
        if (![400, 403, 404].includes(error.status)) throw error
      }
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name))
  }

  async function completePath(params, args, items, allowedRoots) {
    const word = params.word ?? ''
    if (typeof word !== 'string' || word.includes('\0')) throw requestError(400, 'Invalid path prefix')
    const trailingSeparator = word.endsWith(sep)
    const head = trailingSeparator ? word : dirname(word)
    const prefix = trailingSeparator ? '' : basename(word)
    const absolute = isAbsolute(word)
    const homeRelative = word.startsWith(`~${sep}`)
    let base
    let entries
    try {
      let parent = head
      if (!absolute) {
        base = homeRelative
          ? (await homeDirectory(items, allowedRoots, args.signal))?.cwd
          : (await resolveDirectory(params.cwd, args, items, allowedRoots)).cwd
        if (!base) return { items: [] }
        parent = resolve(base, homeRelative ? head.slice(2) : head)
      }
      const selected = await directory(parent, allowedRoots, args.signal)
      entries = await listDirectories(selected.cwd, allowedRoots, args.signal, prefix)
    } catch (error) {
      if (![403, 404].includes(error.status)) throw error
      return { items: [] }
    }
    return { items: entries.slice(0, 100).map(entry => {
      const text = absolute ? entry.cwd : relative(base, entry.cwd)
      return {
        text: `${homeRelative ? `~${sep}` : ''}${text}${sep}`,
        display: `${entry.name}${sep}`,
        kind: 'directory',
      }
    }) }
  }

  async function http(args) {
    if (args.method !== 'GET' || !httpRoutes.has(args.path)) return undefined
    const signal = scopedSignal(args.signal)
    const { items: allItems, archivedSessionIds } = await snapshot(signal)
    const grants = workspaceGrants(args)
    const items = visibleWorkspaces(allItems, grants)
    if (args.path === '/api/profiles/projects/tree') {
      const archived = new Set(archivedSessionIds)
      const projects = items.map(item => projectNode(item, archived))
      return { errors: [], projects, scoped_session_ids: [...new Set(projects.flatMap(item => item.sessionIds))], active_id: null }
    }

    const allowedRoots = await pathRoots(allItems, signal, grants)
    if (args.path === '/api/chat/workspaces') {
      const home = (await homeDirectory(items, allowedRoots, signal))?.cwd ?? ''
      const active = activeProject(items, args)
      const activeDirectory = (await activeHome(active, allowedRoots, signal))?.cwd
      return { default_cwd: activeDirectory ?? home, home, projects: items.map(projectInfo), repos: [], scan_enabled: false }
    }
    const requestedPath = typeof args.query?.get === 'function' ? args.query.get('path') : args.query?.path
    const { cwd, root } = await resolveDirectory(requestedPath, { ...args, signal }, items, allowedRoots)
    const entries = await listDirectories(cwd, allowedRoots, signal)
    signal.throwIfAborted()
    return {
      path: cwd,
      parent: cwd === root ? null : dirname(cwd),
      root,
      locked_root: root,
      can_change_path: true,
      entries: entries.map(fileEntry),
    }
  }

  function project(items, id) {
    const key = nonBlank(id, 'Project ID')
    const workspace = items.find(item => item.workspaceId === key)
    if (!workspace) throw requestError(404, 'Workspace was not found')
    return workspace
  }

  function projectList(items, args) {
    return { projects: items.map(projectInfo), active_id: activeProject(items, args)?.workspaceId ?? null }
  }

  async function createProject(params, args, items) {
    const title = nonBlank(params.name, 'Project name')
    const folders = params.folders ?? []
    if (!Array.isArray(folders) || folders.length > 1) throw requestError(400, 'A project requires one directory')
    const path = params.primary_path ?? folders[0]
    const allowedRoots = await pathRoots(items, args.signal)
    const { cwd } = await directory(path, allowedRoots, args.signal)
    if (folders.length && (await directory(folders[0], allowedRoots, args.signal)).cwd !== cwd) {
      throw requestError(400, 'Project folder and primary path refer to different directories')
    }
    if (items.some(item => item.title === title && item.path !== cwd)) {
      throw requestError(409, 'Workspace name is already in use')
    }
    const created = await workspaceCall('create', { path: cwd }, args.signal)
    let workspace = created.workspace
    if (created.created && workspace.title !== title) {
      const renamed = await workspaceCall('rename', { workspaceId: workspace.workspaceId, title }, args.signal)
      workspace = renamed.workspace
    }
    if (params.use === true) selectProject(workspace.workspaceId, args)
    return { project: projectInfo(workspace) }
  }

  async function rpc(args) {
    if (!projectMethods.has(args.method)) return undefined
    const signal = scopedSignal(args.signal)
    signal.throwIfAborted()
    registerSubscriber(args.profile, args.connection)
    const callArgs = { ...args, signal }
    const params = args.params ?? {}
    const grants = workspaceGrants(args)
    if (grants !== undefined && args.method === 'projects.create') {
      throw requestError(403, 'Scoped devices cannot register new workspaces')
    }
    const { items: allItems, archivedSessionIds, pinnedSessionIds } = await snapshot(signal)
    const items = visibleWorkspaces(allItems, grants)

    switch (args.method) {
      case 'projects.list':
        return projectList(items, args)
      case 'projects.tree': {
        const archived = new Set(archivedSessionIds)
        const pinned = new Set(pinnedSessionIds)
        const projects = items.map(item => projectNode(item, archived))
        const previewLimit = projectLimit(params.preview_limit, 3)
        const sessionLimit = projectLimit(params.session_limit, previewLimit)
        if (projects.some(node => node.sessionIds.length) && Math.max(previewLimit, sessionLimit) > 0) {
          const { items: summaries } = await dsh.call('session', 'list', { _request: {} }, signal)
          const summariesById = new Map(summaries.map(item => [item.sessionId, item]))
          for (const node of projects) addProjectRows(node, summariesById, pinned, args.profile, previewLimit, sessionLimit)
        }
        return { projects, scoped_session_ids: [...new Set(projects.flatMap(node => node.sessionIds))], active_id: activeProject(items, args)?.workspaceId ?? null }
      }
      case 'projects.set_active':
        return selectProject(params.id === null ? null : project(items, params.id).workspaceId, args)
      case 'projects.create':
        return createProject(params, callArgs, items)
      case 'projects.update': {
        const workspace = project(items, params.id)
        if (params.name == null) return { project: projectInfo(workspace) }
        const renamed = await workspaceCall('rename', { workspaceId: workspace.workspaceId, title: nonBlank(params.name, 'Project name') }, signal)
        return { project: projectInfo(renamed.workspace) }
      }
      case 'projects.delete': {
        const { workspaceId } = project(items, params.id)
        await workspaceCall('delete', { workspaceId }, signal)
        for (const [key, activeId] of activeProjects) {
          if (activeId === workspaceId) activeProjects.delete(key)
        }
        // Deletion unregisters a workspace and may detach its sessions, but does
        // not modify the filesystem or grant the device another workspace ID.
        return projectList(visibleWorkspaces((await snapshot(signal)).items, grants), args)
      }
      case 'projects.project_sessions': {
        const workspace = project(items, params.project_id)
        const node = projectNode(workspace, new Set(archivedSessionIds))
        const limit = projectLimit(params.session_limit, 200)
        if (node.sessionIds.length === 0 || limit === 0) return { project: node }
        const { items: summaries } = await dsh.call('session', 'list', { _request: {} }, signal)
        const summariesById = new Map(summaries.map(item => [item.sessionId, item]))
        return { project: addProjectRows(node, summariesById, new Set(pinnedSessionIds), args.profile, limit, limit) }
      }
      case 'complete.path':
        return completePath(params, callArgs, items, await pathRoots(allItems, signal, grants))
    }
  }

  function notifySubscribers() {
    for (const { connection, profiles } of subscribers.values()) {
      if (connection.signal.aborted) continue
      for (const profile of profiles) {
        try {
          connection.emit({ type: 'projects.changed', payload: { profile } })
        } catch {
          logger?.warn?.('Could not deliver workspace change notification')
        }
      }
    }
  }

  async function followChanges(signal) {
    let observed = false
    while (!signal.aborted) {
      try {
        for await (const frame of await dsh.stream('workspace', 'follow', {}, signal)) {
          if (signal.aborted) return
          if (observed || frame.type !== 'baseline') notifySubscribers()
          observed = true
        }
      } catch {
        if (!signal.aborted) logger?.warn?.('DSH workspace change subscription ended')
      }
      if (!signal.aborted) await delay(1_000, undefined, { signal, ref: false }).catch(() => {})
    }
  }

  function registerSubscriber(profile, connection) {
    if (!connection || connection.signal.aborted) return
    const subscriber = subscribers.get(connection.id)
    if (subscriber) {
      subscriber.profiles.add(profile)
      return
    }
    const remove = () => {
      subscribers.delete(connection.id)
      if (!subscribers.size) watcher?.controller.abort()
    }
    subscribers.set(connection.id, { connection, profiles: new Set([profile]), remove })
    connection.signal.addEventListener('abort', remove, { once: true })
    if (!watcher || watcher.controller.signal.aborted) {
      const controller = new AbortController()
      watcher = { controller, done: followChanges(scopedSignal(controller.signal)) }
    }
  }

  async function close() {
    lifetime.abort()
    for (const { connection, remove } of subscribers.values()) connection.signal.removeEventListener('abort', remove)
    subscribers.clear()
    activeProjects.clear()
    await watcher?.done
  }

  return { http, rpc, resolveCwd, resolveConfiguredDefault, filterSessions, authorizeSession, canDeliverSession, close }
}
