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
