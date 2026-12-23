import assert from 'node:assert/strict'
import { EventEmitter, on } from 'node:events'
import { mkdtemp, mkdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createWorkspaces } from '../src/workspaces.mjs'

const stamp = '2026-12-21T11:00:00.000Z'
const seconds = Date.parse(stamp) / 1_000
const device = { id: 'phone' }
const profile = 'office'

function workspace(workspaceId, path, title, sessionIds = []) {
  return { workspaceId, path, title, sessionIds, createdAt: stamp, updatedAt: stamp }
}

function makeDsh(items, summaries = []) {
  const calls = []
  const follows = new EventEmitter()
  let subscriberCount = 0
  let streamCalls = 0
  return {
    calls,
    follows,
    get subscribers() { return subscriberCount },
    get streamCalls() { return streamCalls },
    async stream(namespace, method, args, signal) {
      streamCalls++
      assert.deepEqual([namespace, method, args], ['workspace', 'follow', {}])
      return (async function* () {
        const events = on(follows, 'change', { signal })
        subscriberCount++
        try {
          yield {
            type: 'baseline',
            value: { items: structuredClone(items), archivedSessionIds: ['archived'], pinnedSessionIds: ['s1'] },
          }
          for await (const [frame] of events) yield frame
        } finally {
          subscriberCount--
          await events.return()
        }
      })()
    },
    async call(namespace, method, args, signal) {
      signal.throwIfAborted()
      calls.push([namespace, method, args])
      if (namespace === 'session' && method === 'list') return { items: summaries }
      assert.equal(namespace, 'workspace')
      const request = args.request
      if (method === 'create') {
        const existing = items.find(item => item.path === request.path)
        if (existing) return { workspace: existing, created: false }
        const created = workspace('new', request.path, 'DSH default')
        items.push(created)
        follows.emit('change', { type: 'upsert', workspace: created })
        return { workspace: created, created: true }
      }
      const index = items.findIndex(item => item.workspaceId === request.workspaceId)
      if (index < 0) throw Object.assign(new Error('not found'), { code: 'workspace/not-found' })
      if (method === 'rename') {
        items[index] = { ...items[index], title: request.title }
        follows.emit('change', { type: 'upsert', workspace: items[index] })
        return { workspace: items[index] }
      }
      assert.equal(method, 'delete')
      items.splice(index, 1)
      follows.emit('change', { type: 'remove', workspaceId: request.workspaceId })
      return { deleted: true }
    },
  }
}

async function fixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-workspace-test-'))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const base = await realpath(temporary)
  const root = join(base, 'approved')
  const unrelated = join(base, 'approved-other')
  const registered = join(base, 'registered')
  await Promise.all([root, unrelated, registered].map(path => mkdir(path)))
  return { root, unrelated, registered }
}

const get = (api, path, query, extra) => api.http({ method: 'GET', profile, device, path, query, ...extra })
const rpc = (api, method, params, extra) => api.rpc({ profile, device, method, params, ...extra })

test('returns Android REST workspace and project tree DTOs with DSH membership', async t => {
  const { root, registered } = await fixture(t)
  const dsh = makeDsh([workspace('w1', registered, 'Product', ['s1', 'archived'])])
  const api = createWorkspaces({ dsh, roots: [root] })
  t.after(() => api.close())

  assert.deepEqual(await get(api, '/api/chat/workspaces', new URLSearchParams('scan=false')), {
    default_cwd: root,
    home: root,
    scan_enabled: false,
    repos: [],
    projects: [{
      id: 'w1', slug: 'w1', name: 'Product', description: null, color: null,
      icon: null, board_slug: null, primary_path: registered, archived: false,
      created_at: seconds, folders: [{ path: registered, label: null, is_primary: true, added_at: seconds }],
    }],
  })
  assert.deepEqual(await get(api, '/api/profiles/projects/tree', { profile }), {
    active_id: null,
    errors: [],
    scoped_session_ids: ['s1'],
    projects: [{
      id: 'w1', label: 'Product', path: registered, color: null, icon: null, isAuto: false, isNoProject: false,
      lastActive: seconds, previewSessions: [], repos: [], sessionCount: 1, sessionIds: ['s1'],
      totalCostUsd: 0, totalTokens: 0,
    }],
  })
  assert.equal(dsh.subscribers, 0)
  assert.equal(await get(api, '/api/files/read', {}), undefined)
  assert.equal(await api.http({ method: 'DELETE', path: '/api/files' }), undefined)
  assert.equal(await rpc(api, 'session.interrupt', {}), undefined)
})

test('an explicit default workspace is independent of registry order and active device selection', async t => {
  const { root, registered, unrelated } = await fixture(t)
  const items = [workspace('first', root, 'First'), workspace('chosen', registered, 'Empty')]
  const dsh = makeDsh(items)
  const api = createWorkspaces({ dsh, defaultWorkspace: 'chosen' })
  t.after(() => api.close())
  assert.deepEqual(await api.resolveCwd(undefined, { profile, device }), { cwd: registered, workspaceId: 'chosen' })
  assert.equal((await get(api, '/api/chat/workspaces')).home, registered)
  assert.equal((await get(api, '/api/chat/workspaces')).default_cwd, registered)
  items.reverse()
  items[0].title = 'Renamed'
  assert.equal(await api.resolveConfiguredDefault(), registered)
  assert.equal((await api.resolveCwd(undefined, { profile, device })).workspaceId, 'chosen')
  await rpc(api, 'projects.set_active', { id: 'first' })
  assert.equal((await api.resolveCwd(undefined, { profile, device })).workspaceId, 'first')
  assert.equal((await get(api, '/api/chat/workspaces')).default_cwd, root)
  assert.equal((await get(api, '/api/chat/workspaces')).home, registered)
  assert.equal(await api.resolveConfiguredDefault(), registered)
  assert.equal((await api.resolveCwd(root)).workspaceId, 'first')
  await assert.rejects(api.resolveCwd(unrelated), { status: 403 })
})

test('default workspace accepts a unique title or authorized path and rejects invalid choices', async t => {
  const { root, registered, unrelated } = await fixture(t)
  const items = [workspace('first', root, 'First'), workspace('chosen', registered, 'Empty')]
  const dsh = makeDsh(items)
  for (const choice of ['Empty', registered]) {
    const api = createWorkspaces({ dsh, defaultWorkspace: choice })
    t.after(() => api.close())
    assert.equal(await api.resolveConfiguredDefault(), registered)
    assert.equal((await api.resolveCwd()).workspaceId, 'chosen')
  }
  for (const [choice, status] of [['Missing', 404], [unrelated, 403]]) {
    const api = createWorkspaces({ dsh, defaultWorkspace: choice })
    t.after(() => api.close())
    await assert.rejects(api.resolveCwd(), { status })
    assert.equal((await api.resolveCwd(root)).workspaceId, 'first')
  }
  items.push(workspace('duplicate', unrelated, 'Empty'))
  const ambiguous = createWorkspaces({ dsh, defaultWorkspace: 'Empty' })
  t.after(() => ambiguous.close())
  await assert.rejects(ambiguous.resolveConfiguredDefault(), { status: 404 })
})

test('native Projects catalog returns every DSH workspace with bounded previews', async t => {
  const { root, registered } = await fixture(t)
  const dsh = makeDsh([workspace('w1', registered, 'Product', ['s1', 's2', 'archived']), workspace('w2', root, 'Other', ['s3'])], [
    { sessionId: 's1', updatedAt: Date.parse(stamp), running: true, cwd: registered, projections: { values: { title: 'Work' } } },
    { sessionId: 's2', updatedAt: Date.parse(stamp), running: false, cwd: registered },
    { sessionId: 's3', updatedAt: Date.parse(stamp), running: false, cwd: root },
  ])
  const api = createWorkspaces({ dsh })
  t.after(() => api.close())
  await rpc(api, 'projects.set_active', { id: 'w2' })
  const tree = await rpc(api, 'projects.tree', { profile, preview_limit: 1 })
  assert.deepEqual(tree.projects.map(node => node.id), ['w1', 'w2'])
  assert.equal(tree.active_id, 'w2')
  assert.deepEqual(tree.scoped_session_ids, ['s1', 's2', 's3'])
  assert.deepEqual(tree.projects.map(node => node.sessionCount), [2, 1])
  assert.deepEqual(tree.projects.map(node => node.previewSessions.map(row => row.id)), [['s1'], ['s3']])
  assert.equal(tree.projects[0].repos[0].groups[0].isGit, false)
  assert.deepEqual(dsh.calls, [['session', 'list', { _request: {} }]])
  const noPreviews = await rpc(api, 'projects.tree', { profile, preview_limit: 0, session_limit: 0 })
  assert.deepEqual(noPreviews.projects.map(node => node.previewSessions), [[], []])
  assert.equal(dsh.calls.length, 1)
})

test('returns grouped project sessions with the APK ProjectTreeSession shape', async t => {
  const { registered } = await fixture(t)
  const dsh = makeDsh([workspace('w1', registered, 'Product', ['s1', 's2', 'archived'])], [
    { sessionId: 's1', updatedAt: Date.parse(stamp), running: true, cwd: registered, projections: { values: { title: 'Work' } } },
    { sessionId: 's2', updatedAt: Date.parse(stamp), running: false, cwd: registered },
    { sessionId: 'archived', updatedAt: Date.parse(stamp), running: false },
    { sessionId: 'off-project', updatedAt: Date.parse(stamp), running: false },
  ])
  const api = createWorkspaces({ dsh })
  t.after(() => api.close())
  const { project } = await rpc(api, 'projects.project_sessions', { project_id: 'w1', session_limit: 1 })
  assert.deepEqual(project.sessionIds, ['s1', 's2'])
  assert.equal(project.sessionCount, 2)
  const rows = [{ id: 's1', title: 'Work', last_active: seconds, is_active: true, cwd: registered, pinned: true, profile }]
  assert.deepEqual(project.previewSessions, rows)
  assert.deepEqual(project.repos, [{
    id: 'w1', label: 'Product', path: registered, sessionCount: 2,
    groups: [{ id: 'w1', label: 'Product', path: registered, isMain: true, isKanban: false, isGit: false, sessions: rows }],
  }])
  assert.deepEqual(dsh.calls, [['session', 'list', { _request: {} }]])
})

test('routes creation, rename and removal through the DSH registry and scopes active selection', async t => {
  const { root, registered } = await fixture(t)
  const dsh = makeDsh([workspace('existing', registered, 'Existing')])
  const api = createWorkspaces({ dsh, roots: [root] })
  t.after(() => api.close())
  const sourceFile = join(root, 'keep.txt')
  await writeFile(sourceFile, 'keep')

  const create = { name: 'Mobile project', primary_path: root, folders: [root], use: true }
  assert.equal((await rpc(api, 'projects.create', create)).project.name, 'Mobile project')
  assert.deepEqual(dsh.calls, [
    ['workspace', 'create', { request: { path: root } }],
    ['workspace', 'rename', { request: { workspaceId: 'new', title: 'Mobile project' } }],
  ])
  assert.equal((await rpc(api, 'projects.create', create)).project.name, 'Mobile project')
  assert.equal(dsh.calls.filter(call => call[1] === 'rename').length, 1)
  assert.deepEqual(await api.resolveCwd(undefined, { profile, device }), { cwd: root, workspaceId: 'new' })
  assert.equal((await rpc(api, 'projects.update', { id: 'new', name: 'Renamed' })).project.name, 'Renamed')
  assert.deepEqual(await rpc(api, 'projects.set_active', { id: 'existing' }), { active_id: 'existing' })
  assert.deepEqual(await api.resolveCwd(undefined, { profile, device }), { cwd: registered, workspaceId: 'existing' })
  assert.deepEqual(await api.resolveCwd(undefined, { profile: 'personal', device }), { cwd: root, workspaceId: 'new' })
  assert.deepEqual(await api.resolveCwd(undefined, { profile, device: { id: 'other' } }), { cwd: root, workspaceId: 'new' })
  assert.deepEqual(await rpc(api, 'projects.set_active', { id: null }), { active_id: null })
  assert.equal((await rpc(api, 'projects.delete', { id: 'new' })).active_id, null)
  assert.deepEqual(dsh.calls.at(-1), ['workspace', 'delete', { request: { workspaceId: 'new' } }])
  assert.equal((await stat(sourceFile)).isFile(), true)
  assert.deepEqual(await api.resolveCwd(root), { cwd: root })
  await assert.rejects(rpc(api, 'projects.update', { id: 'new', name: 'Missing' }), { status: 404 })
})

test('canonicalizes authorized directory paths and keeps browsing within directory roots', async t => {
  const { root, unrelated, registered } = await fixture(t)
  const child = join(root, 'child')
  const file = join(root, 'ignored.txt')
  const escape = join(root, 'escape')
  await mkdir(child)
  await writeFile(file, 'no')
  await symlink(child, join(root, 'alias'), 'dir')
  await symlink(unrelated, escape, 'dir')
  const dsh = makeDsh([workspace('w1', registered, 'Registered')])
  const api = createWorkspaces({ dsh, roots: [root] })
  t.after(() => api.close())
  assert.deepEqual(await api.resolveCwd(join(root, 'alias')), { cwd: child })
  assert.deepEqual(await api.resolveCwd(registered), { cwd: registered, workspaceId: 'w1' })
  await assert.rejects(api.resolveCwd(unrelated), { status: 403 })
  await assert.rejects(api.resolveCwd(escape), { status: 403 })
  await assert.rejects(api.resolveCwd(file), { status: 400, rpcCode: -32602 })
  await assert.rejects(api.resolveCwd('relative/child'), { status: 400 })
  await assert.rejects(rpc(api, 'projects.create', { name: 'Escape', primary_path: escape }), { status: 403 })
  const { entries, parent, locked_root: lockedRoot } = await get(api, '/api/files', new URLSearchParams({ path: root }))
  assert.deepEqual(entries, ['alias', 'child'].map(name => ({
    name, path: child, is_directory: true, mime_type: null, size: null, mtime: null,
  })))
  assert.equal(parent, null)
  assert.equal(lockedRoot, root)
  assert.equal((await get(api, '/api/files', { path: child })).parent, root)
  await assert.rejects(get(api, '/api/files', { path: unrelated }), { status: 403 })
  assert.deepEqual(await rpc(api, 'complete.path', { cwd: root, word: 'ch' }), {
    items: [{ text: 'child/', display: 'child/', kind: 'directory' }],
  })
  assert.deepEqual(await rpc(api, 'complete.path', { cwd: root, word: 'es' }), { items: [] })
  assert.deepEqual(await rpc(api, 'complete.path', { word: '~/ch' }), {
    items: [{ text: '~/child/', display: 'child/', kind: 'directory' }],
  })
  assert.deepEqual(await rpc(api, 'complete.path', { word: join(root, 'ch') }), {
    items: [{ text: `${child}/`, display: 'child/', kind: 'directory' }],
  })
  assert.equal(dsh.calls.length, 0)
})

test('scopes workspace catalogs, active selection, project writes and membership by stable IDs', async t => {
  const { root, registered, unrelated } = await fixture(t)
  const items = [workspace('allowed', registered, 'Allowed', ['s1', 'archived']), workspace('hidden', unrelated, 'Hidden', ['other'])]
  const dsh = makeDsh(items, [
    { sessionId: 's1', updatedAt: stamp, cwd: unrelated },
    { sessionId: 'other', updatedAt: stamp, cwd: registered },
  ])
  const api = createWorkspaces({ dsh, roots: [root], defaultWorkspace: 'hidden' })
  t.after(() => api.close())
  const scoped = { device: { ...device, workspaceIds: ['allowed', 'missing'] } }
  await rpc(api, 'projects.set_active', { id: 'hidden' })
  const listing = await get(api, '/api/chat/workspaces', {}, scoped)
  assert.deepEqual(listing.projects.map(item => item.id), ['allowed'])
  assert.equal(listing.default_cwd, registered)
  assert.equal(listing.home, registered)
  const httpTree = await get(api, '/api/profiles/projects/tree', {}, scoped)
  assert.deepEqual(httpTree.projects.map(item => item.id), ['allowed'])
  assert.deepEqual(httpTree.scoped_session_ids, ['s1'])
  const wsList = await rpc(api, 'projects.list', {}, scoped)
  assert.deepEqual(wsList.projects.map(item => item.id), ['allowed'])
  assert.equal(wsList.active_id, null)
  const tree = await rpc(api, 'projects.tree', {}, scoped)
  assert.deepEqual(tree.scoped_session_ids, ['s1'])
  assert.deepEqual(tree.projects[0].previewSessions.map(row => row.id), ['s1'])
  assert.deepEqual(await rpc(api, 'projects.set_active', { id: 'allowed' }, scoped), { active_id: 'allowed' })
  for (const [method, params] of [
    ['projects.set_active', { id: 'hidden' }],
    ['projects.project_sessions', { project_id: 'hidden' }],
    ['projects.update', { id: 'hidden', name: 'Hijacked' }],
    ['projects.delete', { id: 'hidden' }],
  ]) await assert.rejects(rpc(api, method, params, scoped), { status: 404 })
  await assert.rejects(rpc(api, 'projects.create', { name: 'New', primary_path: registered }, scoped), { status: 403 })
  assert.equal(dsh.calls.filter(call => call[0] === 'workspace').length, 0)
  assert.equal((await rpc(api, 'projects.update', { id: 'allowed', name: 'Renamed' }, scoped)).project.name, 'Renamed')
  assert.equal((await rpc(api, 'projects.project_sessions', { project_id: 'allowed' }, scoped)).project.id, 'allowed')
  assert.deepEqual(await rpc(api, 'projects.delete', { id: 'allowed' }, scoped), { projects: [], active_id: null })
  assert.equal(await api.authorizeSession('s1', scoped), false)
  assert.deepEqual(items.map(item => item.workspaceId), ['hidden'])
  assert.equal((await stat(registered)).isDirectory(), true)
  await assert.rejects(api.resolveCwd(registered, scoped), { status: 403 })
  assert.deepEqual((await get(api, '/api/chat/workspaces', {}, scoped)).projects, [])
})

test('explicitly empty workspace grants have no directory, projects or session access', async t => {
  const { root, registered } = await fixture(t)
  const dsh = makeDsh([workspace('w', registered, 'Product', ['s1'])])
  const api = createWorkspaces({ dsh, roots: [root] })
  t.after(() => api.close())
  const empty = { device: { ...device, workspaceIds: [] } }
  assert.deepEqual(await get(api, '/api/chat/workspaces', {}, empty), {
    default_cwd: '', home: '', projects: [], repos: [], scan_enabled: false,
  })
  assert.deepEqual(await rpc(api, 'projects.tree', {}, empty), { projects: [], scoped_session_ids: [], active_id: null })
  await assert.rejects(get(api, '/api/files', { path: root }, empty), { status: 403 })
  await assert.rejects(api.resolveCwd(registered, empty, { forCreation: true }), { status: 403 })
  assert.deepEqual(await rpc(api, 'complete.path', { word: `${registered}/` }, empty), { items: [] })
  const before = dsh.streamCalls
  assert.deepEqual(await api.filterSessions([{ sessionId: 's1' }], empty), [])
  assert.equal(await api.authorizeSession('s1', empty), false)
  assert.equal(dsh.streamCalls, before)
})

test('scoped directory policy excludes global roots, nested ungranted roots and symlink escapes', async t => {
  const { root, registered, unrelated } = await fixture(t)
  const child = join(registered, 'child')
  const nested = join(registered, 'nested-workspace')
  await mkdir(child)
  await mkdir(nested)
  await symlink(unrelated, join(registered, 'escape'), 'dir')
  await symlink(nested, join(registered, 'nested-link'), 'dir')
  await symlink(child, join(registered, 'alias'), 'dir')
  const dsh = makeDsh([
    workspace('w1', registered, 'Granted', ['s1']),
    workspace('w2', nested, 'Ungrant', ['s2']),
    workspace('w3', unrelated, 'Other granted', ['s3']),
  ])
  const api = createWorkspaces({ dsh, roots: [root], defaultWorkspace: root })
  t.after(() => api.close())
  const scoped = { device: { ...device, workspaceIds: ['w1', 'w3'] } }
  assert.equal((await get(api, '/api/chat/workspaces', {}, scoped)).home, registered)
  const { entries, locked_root: lockedRoot } = await get(api, '/api/files', { path: registered }, scoped)
  assert.deepEqual(entries.map(entry => entry.name), ['alias', 'child'])
  assert.equal(lockedRoot, registered)
  for (const path of [root, nested, join(registered, 'nested-link'), join(registered, 'escape')]) {
    await assert.rejects(api.resolveCwd(path, scoped), { status: 403 })
    await assert.rejects(get(api, '/api/files', { path }, scoped), { status: 403 })
  }
  assert.deepEqual(await rpc(api, 'complete.path', { cwd: registered, word: 'nested' }, scoped), { items: [] })
  assert.deepEqual(await api.resolveCwd(join(registered, 'alias'), scoped), { cwd: child })
  await assert.rejects(api.resolveCwd(child, scoped, { forCreation: true }), { status: 403 })
  assert.deepEqual(await api.resolveCwd(registered, scoped, { forCreation: true }), { cwd: registered, workspaceId: 'w1' })
  assert.deepEqual(await api.resolveCwd(child, scoped, { sessionId: 's1' }), { cwd: child })
  await assert.rejects(api.resolveCwd(unrelated, scoped, { sessionId: 's1' }), { status: 403 })
  await assert.rejects(api.resolveCwd(child, scoped, { sessionId: 'unknown' }), { status: 403 })
  const nestedOnly = { device: { ...device, workspaceIds: ['w2'] } }
  assert.deepEqual(await api.resolveCwd(nested, nestedOnly), { cwd: nested, workspaceId: 'w2' })
  await assert.rejects(api.resolveCwd(registered, nestedOnly), { status: 403 })
})

test('session authorization uses a single current registry snapshot and fails closed', async t => {
  const { registered, unrelated } = await fixture(t)
  const items = [workspace('w1', registered, 'Allowed', ['s1', 'archived']), workspace('w2', unrelated, 'Hidden', ['s2'])]
  const dsh = makeDsh(items)
  const api = createWorkspaces({ dsh })
  t.after(() => api.close())
  const rows = [
    { sessionId: 's1', cwd: unrelated }, { sessionId: 's2', cwd: registered },
    { sessionId: 'unbound', cwd: registered }, { sessionId: 'archived' }, {},
  ]
  const scoped = { device: { ...device, workspaceIds: ['w1'] } }
  assert.equal(await api.filterSessions(rows, { device }), rows)
  assert.equal(await api.authorizeSession('unbound', { device }), true)
  assert.equal(dsh.streamCalls, 0)
  assert.deepEqual(await api.filterSessions(rows, scoped), [rows[0], rows[3]])
  assert.equal(dsh.streamCalls, 1)
  assert.equal(await api.authorizeSession('s2', scoped), false)
  assert.equal(await api.authorizeSession('s1', scoped), true)
  items[0].sessionIds.splice(0, 1)
  assert.equal(await api.authorizeSession('s1', scoped), false)
  assert.deepEqual(await api.filterSessions(rows, scoped), [rows[3]])
  dsh.stream = async () => { throw new Error('registry unavailable') }
  assert.deepEqual(await api.filterSessions(rows, scoped), [])
  assert.equal(await api.authorizeSession('archived', scoped), false)
  assert.equal(api.canDeliverSession('archived', scoped), false)
  dsh.sessionInWorkspaces = (id, grants) => items.some(item => grants.includes(item.workspaceId) && item.sessionIds.includes(id))
  assert.equal(api.canDeliverSession('archived', scoped), true)
  assert.equal(api.canDeliverSession('s2', scoped), false)
  assert.equal(await api.authorizeSession('archived', scoped), true)
  items.splice(0, 1)
  assert.equal(api.canDeliverSession('archived', scoped), false)
  assert.equal(await api.authorizeSession('archived', scoped), false)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(api.authorizeSession('archived', { ...scoped, signal: controller.signal }), { name: 'AbortError' })
})

test('project tree builds one summary index and preserves registry order and bounded previews', async t => {
  const { registered, unrelated } = await fixture(t)
  let reads = 0
  const summaries = ['blank', 's1', 's2', 'subagent', 's3'].map(id => ({
    get sessionId() { reads++; return id },
    updatedAt: stamp,
    blank: id === 'blank',
    origin: id === 'subagent' ? 'subagent' : undefined,
  }))
  const dsh = makeDsh([
    workspace('w1', registered, 'First', ['blank', 's2', 's1']),
    workspace('w2', unrelated, 'Second', ['subagent', 's3']),
  ], summaries)
  const api = createWorkspaces({ dsh })
  t.after(() => api.close())
  const tree = await rpc(api, 'projects.tree', { preview_limit: 1, session_limit: 2 })
  assert.equal(reads, summaries.length)
  assert.equal(dsh.streamCalls, 1)
  assert.deepEqual(tree.projects.map(item => item.previewSessions.map(row => row.id)), [['s2'], ['s3']])
  assert.deepEqual(tree.projects.map(item => item.repos[0].groups[0].sessions.map(row => row.id)), [['s2', 's1'], ['s3']])
  assert.deepEqual(tree.projects.map(item => item.sessionCount), [3, 2])
})

test('uses current DSH registry roots and stops its own follow subscriptions on disconnect', async t => {
  const { registered } = await fixture(t)
  const items = [workspace('w1', registered, 'Project')]
  const dsh = makeDsh(items)
  const api = createWorkspaces({ dsh })
  t.after(() => api.close())
  const controller = new AbortController()
  const delivered = new EventEmitter()
  const connection = { id: 'socket', signal: controller.signal, emit: event => delivered.emit('event', event) }
  await rpc(api, 'projects.list', {}, { connection })
  assert.equal(dsh.subscribers, 1)
  const next = on(delivered, 'event', { signal: AbortSignal.timeout(1_000) })
  items.splice(0, 1)
  dsh.follows.emit('change', { type: 'remove', workspaceId: 'w1' })
  assert.deepEqual((await next.next()).value, [{ type: 'projects.changed', payload: { profile } }])
  await next.return()
  await assert.rejects(api.resolveCwd(registered), { status: 403 })
  await assert.rejects(api.resolveCwd(), { status: 403 })
  controller.abort()
  await api.close()
  assert.equal(dsh.subscribers, 0)
  await assert.rejects(api.resolveCwd(registered), { name: 'AbortError' })
})
