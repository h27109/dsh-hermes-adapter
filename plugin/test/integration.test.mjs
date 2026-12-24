import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket from 'ws';
import { Config, createLocalBackend } from '../index.mjs';
import { startHermesServer } from '../src/hermes-server.mjs';
import { createProfileRouter } from '../src/profiles.mjs';

async function exchange(ws, request) {
  const response = new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      ws.off('message', receive);
      if (error) reject(error);
      else resolve(value);
    };
    const receive = raw => {
      const result = JSON.parse(raw);
      if (result.id === request.id) finish(null, result);
    };
    const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${request.method}`)), 3_000);
    ws.on('message', receive);
  });
  ws.send(JSON.stringify({ jsonrpc: '2.0', ...request }));
  return response;
}

test('the packaged configuration enables the local office profile on the loopback listener', () => {
  const config = Config({});
  assert.equal(config.listen.host, '127.0.0.1');
  assert.equal(config.listen.port, 9132);
  assert.equal(config.defaultProfile, 'office');
  assert.equal(config.profiles.office.backend, 'local');
  assert.deepEqual(config.devices[0].profiles, ['office']);
  assert.equal(config.devices[0].workspaceAccess, undefined);
  const { devices: [existing, scoped] } = Config({ devices: [
    { id: 'existing', profiles: ['office'] }, { id: 'scoped', profiles: ['office'], workspaceAccess: {} },
  ] });
  assert.equal(existing.workspaceAccess, undefined);
  assert.deepEqual(scoped.workspaceAccess, {});
});

test('native Routines list and detail read the actual DSH schedule catalog through the authenticated profile', async t => {
  const task = {
    id: 'schedule-test', kind: 'rrule', rrule: 'DTSTART;TZID=Asia/Shanghai:20261223T083000\nRRULE:FREQ=DAILY',
    title: 'Daily routine', prompt: 'Read the report', status: 'active', scheduledAt: '2026-12-23T00:30:00.000Z',
    target: { kind: 'new', create: { cwd: '/work' } },
    lastDelivery: { deliveredAt: '2026-12-22T00:30:00.000Z' },
  };
  const dsh = { async call(namespace, method, args) {
    assert.equal(namespace, 'schedule');
    if (method === 'catalog') { assert.deepEqual(args, {}); return [task]; }
    assert.equal(method, 'view');
    return args.request.id === task.id ? task : { id: args.request.id, code: 'schedule_not_found' };
  } };
  const local = createLocalBackend({ dsh, workspaceRoots: [] });
  const router = createProfileRouter({ profiles: { office: { backend: 'local' } }, defaultProfile: 'office', local });
  const server = await startHermesServer({ port: 0, router, authenticate: token => token === 'fixture' ? { id: 'phone', profiles: ['office'] } : null });
  t.after(async () => { await router.close(); await server.close(); });
  const get = (path, authenticated = true) => fetch(`http://127.0.0.1:${server.address.port}${path}`, { headers: authenticated ? { 'X-Hermes-Session-Token': 'fixture' } : {} });
  const list = await get('/api/cron/jobs?profile=office');
  assert.equal(list.status, 200);
  const [row] = await list.json();
  assert.equal(row.id, task.id);
  assert.equal(row.profile, 'office');
  assert.equal(row.name, task.title);
  assert.equal(row.prompt, task.prompt);
  assert.equal(row.schedule.kind, 'rrule');
  assert.equal(row.schedule_display, task.rrule);
  assert.equal(row.next_run_at, task.scheduledAt);
  assert.equal(row.last_run_at, task.lastDelivery.deliveredAt);
  assert.equal(row.enabled, true);
  assert.equal(row.state, 'scheduled');
  assert.equal(row.is_default_profile, true);
  const blank = await get('/api/cron/jobs?profile=');
  assert.equal(blank.status, 200);
  assert.deepEqual(await blank.json(), [row]);
  const detail = await get(`/api/cron/jobs/${task.id}?profile=office`);
  assert.equal(detail.status, 200);
  assert.deepEqual(await detail.json(), row);
  assert.equal((await get('/api/cron/jobs/missing?profile=office')).status, 404);
  assert.equal((await get('/api/cron/jobs?profile=other')).status, 403);
  assert.equal((await get('/api/cron/jobs?profile=&profile=other')).status, 400);
  assert.equal((await get('/api/cron/jobs?profile=office', false)).status, 401);
});

test('native Skills lists the DSH profile catalog and an empty Hub through the authenticated route', async t => {
  const dsh = {
    withProfileSkills: (_signal, read) => read({
      list: async () => [
        { name: 'bundled-example', description: 'Included with DSH', source: 'bundled', invocation: { modelInvocable: true } },
        { name: 'shared-example', description: 'Shared skill', source: 'user-agents', invocation: { modelInvocable: false } },
      ],
      get: async name => name === 'shared-example' ? {
        description: 'Shared skill', content: 'Read-only instructions.',
        path: '/host/sensitive/skill.md', invocation: { modelInvocable: false, userInvocable: true },
      } : undefined,
    }),
  };
  const local = createLocalBackend({ dsh, workspaceRoots: [] });
  const router = createProfileRouter({ profiles: { office: { backend: 'local' } }, defaultProfile: 'office', local });
  const server = await startHermesServer({ port: 0, router, authenticate: token => token === 'fixture' ? { id: 'phone', profiles: ['office'] } : null });
  t.after(async () => { await router.close(); await server.close(); });
  const get = (path, token = 'fixture') => fetch(`http://127.0.0.1:${server.address.port}${path}`, { headers: { 'X-Hermes-Session-Token': token } });
  const list = await get('/api/skills?profile=office');
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), [
    { name: 'bundled-example', description: 'Included with DSH', category: 'bundled', enabled: true, locked: true, provenance: 'bundled', usage: 0 },
    { name: 'shared-example', description: 'Shared skill', category: 'shared', enabled: false, locked: true, provenance: 'external', usage: 0 },
  ]);
  const read = await get('/api/skills/content?name=shared-example&profile=office');
  assert.equal(read.status, 200);
  const preview = await read.json();
  assert.equal(preview.path, '/skills/shared-example/SKILL.md');
  assert.match(preview.content, /Read-only instructions\./);
  assert.doesNotMatch(JSON.stringify(preview), /\/host\/sensitive/);
  const hub = await get('/api/skills/hub/sources?profile=office');
  assert.equal(hub.status, 200);
  assert.deepEqual(await hub.json(), { featured: [], index_available: false, installed: {}, sources: [] });
  assert.equal((await get('/api/skills?profile=other')).status, 403);
  assert.equal((await get('/api/skills', 'bad-token')).status, 401);
});

test('native Skills creates, edits and toggles a DSH skill with independent user invocation', async t => {
  const root = '/dsh/skills';
  const skillPath = `${root}/phone-skill/SKILL.md`;
  let stored;
  let version = 0;
  const fs = {
    lstat: async path => {
      if (path === root || (stored !== undefined && path === `${root}/phone-skill`)) return { type: 'directory' };
      if (path === `${root}/aliased`) return { type: 'symlink' };
      if (stored !== undefined && path === skillPath) return { type: 'file', version };
    },
    resolve: async target => target,
    processPath: target => target,
    contains: (parent, target) => target.startsWith(`${parent}/`),
    stat: async target => target === skillPath && stored !== undefined ? { type: 'file', version } : undefined,
    readBytes: async target => {
      assert.equal(target, skillPath);
      return Buffer.from(stored);
    },
    writeText: async (target, content, expected) => {
      assert.equal(target, skillPath);
      assert.deepEqual(expected, stored === undefined ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version });
      stored = content;
      version++;
    },
  };
  const list = async () => stored === undefined ? [] : [{
    name: 'phone-skill', description: 'A phone skill', path: skillPath, source: 'user-dsh',
    invocation: { modelInvocable: !stored.includes('disable-model-invocation: true') },
  }];
  const dsh = {
    skillFiles: () => ({ fs, root }),
    withProfileSkills: (_signal, read) => read({ list, snapshot: async () => ({ skills: await list(), complete: true }) }),
  };
  const local = createLocalBackend({ dsh, workspaceRoots: [] });
  const router = createProfileRouter({ profiles: { office: { backend: 'local' } }, defaultProfile: 'office', local });
  const server = await startHermesServer({ port: 0, router, authenticate: token => ({ id: token, profiles: ['office'], skillManagement: token === 'owner' }) });
  t.after(async () => { await router.close(); await server.close(); });
  const request = (method, path, body, token = 'owner') => fetch(`http://127.0.0.1:${server.address.port}/api/skills${path}`, {
    method, headers: { 'X-Hermes-Session-Token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const content = '---\nname: my-skill\ndescription: A phone skill\nuser-invocable: false\n---\n\nOriginal body.\n';
  const create = { name: 'phone-skill', category: 'Tools', content, profile: 'office' };
  assert.equal((await request('POST', '', create, 'reader')).status, 403);
  const created = await request('POST', '', create);
  assert.equal(created.status, 200);
  const receipt = await created.json();
  assert.equal(receipt.success, true);
  assert.equal(receipt.category, 'Tools');
  assert.match(receipt.skill_md, /name: phone-skill/);
  assert.equal((await request('POST', '', create)).status, 409);
  assert.equal((await request('POST', '', { ...create, name: '../outside' })).status, 400);
  assert.equal((await request('POST', '', { ...create, name: 'aliased' })).status, 409);
  const contentUrl = '/content?name=phone-skill&profile=office';
  const details = await (await request('GET', contentUrl, undefined, 'reader')).json();
  assert.match(details.content, /Original body\./);
  assert.equal(details.path, '/skills/phone-skill/SKILL.md');
  const changed = details.content.replace('Original body.', 'Edited on Android.');
  assert.equal((await request('PUT', '/content', { name: 'phone-skill', content: changed, profile: 'office' })).status, 200);
  for (const enabled of [false, true]) {
    const response = await request('PUT', '/toggle?profile=office', { name: 'phone-skill', enabled, profile: 'office' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { name: 'phone-skill', enabled, ok: true });
    const [row] = await (await request('GET', '?profile=office')).json();
    assert.equal(row.category, 'Tools');
    assert.equal(row.enabled, enabled);
    const { content: current } = await (await request('GET', contentUrl)).json();
    assert.match(current, /Edited on Android\./);
    assert.match(current, /user-invocable: false/);
  }
});

test('native Skills manages grouped DSH skills while rejecting symlinked groups', async t => {
  const root = '/dsh/skills';
  const grouped = `${root}/team/engineering/grouped/SKILL.md`;
  const linked = `${root}/linked/skill/SKILL.md`;
  let stored = '---\nname: grouped\ndescription: A group skill\n---\n\nOriginal instructions.\n';
  const fs = {
    async lstat(path) {
      if (path === grouped || path === linked) return { type: 'file', version: 'group-version' };
      if (path === `${root}/linked`) return { type: 'symlink' };
      return { type: 'directory' };
    },
    resolve: async path => path,
    processPath: target => target,
    contains: (parent, target) => target.startsWith(`${parent}/`),
    async readBytes(target) { assert.equal(target, grouped); return Buffer.from(stored); },
    async writeText(target, content, expected) {
      assert.equal(target, grouped);
      assert.deepEqual(expected, { kind: 'replaceIfVersion', version: 'group-version' });
      stored = content;
    },
  };
  const registry = { async list() {
    return [{ name: 'grouped', path: grouped }, { name: 'linked', path: linked }].map(skill => ({
      ...skill, source: 'user-dsh', provider: 'skill-sets', description: 'A group skill', invocation: { modelInvocable: true },
    }));
  } };
  const dsh = { skillFiles: () => ({ fs, root }), withProfileSkills: (_signal, use) => use(registry) };
  const local = createLocalBackend({ dsh, workspaceRoots: [] });
  const router = createProfileRouter({ profiles: { office: { backend: 'local' } }, defaultProfile: 'office', local });
  const server = await startHermesServer({ port: 0, router, authenticate: () => ({ id: 'owner', profiles: ['office'], skillManagement: true }) });
  t.after(async () => { await router.close(); await server.close(); });
  const request = (method, path, body) => fetch(`http://127.0.0.1:${server.address.port}/api/skills${path}`, {
    method, headers: { 'X-Hermes-Session-Token': 'fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const [group, alias] = await (await request('GET', '')).json();
  assert.equal(group.locked, false);
  assert.equal(group.category, 'team');
  assert.equal(alias.locked, true);
  assert.equal((await request('PUT', '/toggle', { name: 'linked', enabled: false })).status, 403);
  assert.equal((await request('PUT', '/toggle', { name: 'grouped', enabled: false })).status, 200);
  const { content } = await (await request('GET', '/content?name=grouped')).json();
  assert.match(content, /disable-model-invocation: true/);
  assert.match(content, /Original instructions\./);
});

test('HTTP and WebSocket select the same authorized profile, preserving a Web session ID', async t => {
  const webSessionId = 'existing-web-session';
  const dsh = {
    async call(namespace, method, args) {
      assert.equal(namespace, 'session');
      assert.equal(method, 'list');
      assert.deepEqual(args, { _request: {} });
      return { items: [{ sessionId: webSessionId, updatedAt: 1780000000000, agentAvailable: true, running: true, blank: false }] };
    },
    async stream() {
      return (async function* baseline() {
        yield { type: 'baseline', value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } };
      })();
    },
  };
  const local = createLocalBackend({ dsh, workspaceRoots: [] });
  t.after(() => local.close());
  const router = createProfileRouter({
    profiles: { office: { backend: 'local', label: 'Office' } },
    defaultProfile: 'office',
    local,
    resolveCredential: async () => undefined,
  });
  t.after(() => router.close());
  const server = await startHermesServer({
    port: 0,
    host: '127.0.0.1',
    router,
    instanceId: 'test-dsh',
    dshProfile: 'web',
    authenticate: async token => token === 'my-fixture' ? { id: 'android', profiles: ['office'], approvals: false } : null,
  });
  t.after(() => server.close());
  const authority = `127.0.0.1:${server.address.port}`;
  const profiles = await fetch(`http://${authority}/api/profiles`, { headers: { 'X-Hermes-Session-Token': 'my-fixture' } });
  assert.equal(profiles.status, 200);
  assert.equal((await profiles.json()).profiles[0].name, 'office');
  const denied = await fetch(`http://${authority}/api/sessions`);
  assert.equal(denied.status, 401);
  await denied.body.cancel();

  const ws = new WebSocket(`ws://${authority}/api/ws?token=my-fixture`);
  t.after(() => ws.terminate());
  const [raw] = await once(ws, 'message');
  assert.equal(JSON.parse(raw).params.type, 'gateway.ready');
  const active = await exchange(ws, { id: 1, method: 'session.active_list', params: { profile: 'office' } });
  assert.ok(active.result?.sessions?.some(session => session.id === webSessionId));
  const approval = await exchange(ws, { id: 2, method: 'approval.respond', params: { profile: 'office', session_id: webSessionId, choice: 'once' } });
  assert.equal(approval.error?.code, -32003);
});
