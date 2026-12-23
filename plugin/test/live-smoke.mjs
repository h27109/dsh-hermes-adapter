import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { resolveNetwork } from '../src/network.mjs';

const [address, tokenFile, mode] = process.argv.slice(2);
if (!address || !tokenFile || (mode !== undefined && mode !== '--turn')) {
  throw new Error('Usage: node test/live-smoke.mjs URL TOKEN_FILE [--turn]');
}
const origin = new URL(address);
if (origin.protocol !== 'https:') {
  const host = origin.hostname.replace(/^\[|\]$/g, '')
  const privateHttp = origin.protocol === 'http:' && ['loopback', 'lan', 'tailscale'].some(networkMode => {
    try { resolveNetwork({ networkMode, host }); return true } catch { return false }
  });
  if (!privateHttp) throw new Error('Use HTTPS or a loopback, LAN, or Tailscale HTTP IP address');
}
const token = (await readFile(tokenFile, 'utf8')).trim();
const signal = AbortSignal.timeout(mode === '--turn' ? 90_000 : 20_000);

async function get(path, authorized = true) {
  const response = await fetch(new URL(path, origin), {
    headers: authorized ? { 'X-Hermes-Session-Token': token } : {},
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status };
  }
  return { status: response.status, value: await response.json() };
}

function client() {
  const target = new URL('/api/ws', origin);
  target.protocol = origin.protocol === 'https:' ? 'wss:' : 'ws:';
  target.searchParams.set('token', token);
  const ws = new WebSocket(target, { handshakeTimeout: 7_000, followRedirects: false });
  const ready = Promise.withResolvers();
  const pending = new Map();
  const events = [];
  const stop = () => ws.terminate();
  signal.addEventListener('abort', stop, { once: true });
  ws.on('message', buffer => {
    const frame = JSON.parse(buffer.toString());
    if (frame.method === 'event') {
      if (frame.params?.type === 'gateway.ready') ready.resolve(frame.params);
      if (events.length === 1_000) events.shift();
      events.push(frame.params);
    }
    const job = pending.get(frame.id);
    if (!job) return;
    pending.delete(frame.id);
    if (frame.error) job.reject(new Error(`${job.method} returned RPC error ${frame.error.code}`));
    else job.resolve(frame.result);
  });
  ws.on('error', () => ready.reject(new Error('Hermes WebSocket failed to open')));
  ws.once('close', () => {
    signal.removeEventListener('abort', stop);
    const error = new Error('Hermes WebSocket closed');
    ready.reject(error);
    for (const job of pending.values()) job.reject(error);
    pending.clear();
  });
  return {
    ready: ready.promise,
    events,
    rpc(method, params = {}) {
      const id = randomUUID();
      const job = Promise.withResolvers();
      pending.set(id, { ...job, method });
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      return job.promise;
    },
    close: stop,
  };
}

const publicStatus = await get('/api/status', false);
assert.equal(publicStatus.status, 200, 'public adapter status');
assert.equal(publicStatus.value.hermes_dsh_adapter, true, 'origin is the Hermes adapter');
assert.equal(publicStatus.value.adapter_instance_id, undefined, 'public JavaScript sees no Host instance details');
assert.equal((await get('/api/sessions', false)).status, 401, 'history requires a device token');
const status = await get('/api/status');
assert.ok(status.value?.adapter_instance_id, 'authenticated status includes Host instance ID');
const profiles = await get('/api/profiles');
assert.equal(profiles.status, 200, 'authenticated profiles');
const active = await get('/api/profiles/active');
const profile = active.value?.active ?? profiles.value?.profiles?.[0]?.name;
assert.ok(profile, 'active Hermes profile is present');
const sessions = await get(`/api/sessions?profile=${encodeURIComponent(profile)}`);
assert.equal(sessions.status, 200, 'read DSH session list');
assert.ok(Array.isArray(sessions.value.sessions));
const projects = await get(`/api/profiles/projects/tree?profile=${encodeURIComponent(profile)}`);
assert.equal(projects.status, 200, 'read DSH workspace registry');
assert.ok(Array.isArray(projects.value.projects));

async function exerciseTurn(mobile) {
  const workspace = projects.value.projects.find(item => typeof item.path === 'string' && item.path.length > 0);
  assert.ok(workspace, 'FS-backed test workspace');
  const previous = sessions.value.sessions.find(item => typeof item.id === 'string');
  if (previous) {
    const history = await get(`/api/sessions/${encodeURIComponent(previous.id)}/messages?profile=${encodeURIComponent(profile)}&limit=1`);
    assert.equal(history.status, 200, 'can read an existing DSH conversation');
    assert.equal(history.value.session_id, previous.id);
  }
  const key = randomUUID();
  const title = 'Hermes deployment smoke';
  const created = await mobile.rpc('session.create', { profile, cwd: workspace.path, title, idempotency_key: key });
  const sessionId = created.session_id;
  assert.equal(created.stored_session_id, sessionId);
  assert.equal((await mobile.rpc('session.create', { profile, cwd: workspace.path, title, idempotency_key: key })).session_id, sessionId);
  console.log(`Created DSH test session ${sessionId} in an existing workspace.`);

  const marker = 'HERMES_ADAPTER_SMOKE_OK';
  const prompt = { profile, session_id: sessionId, submission_id: randomUUID(), text: `Reply with exactly ${marker}. Do not call tools.` };
  const admitted = await mobile.rpc('prompt.submit', prompt);
  assert.ok(admitted.admission_id, 'DSH accepted the prompt');
  assert.equal((await mobile.rpc('prompt.submit', prompt)).admission_id, admitted.admission_id, 'retry retains the same admission');
  while (!mobile.events.some(event => event?.type === 'message.complete' && event.session_id === sessionId)) {
    signal.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(mobile.events.some(event => event?.type === 'message.delta' && event.session_id === sessionId));
  const second = client();
  try {
    await second.ready;
    const snapshot = await second.rpc('session.resume', { profile, session_id: sessionId });
    assert.equal(snapshot.stored_session_id, sessionId);
    assert.equal(snapshot.messages.filter(row => row.role === 'user' && row.text.includes(marker)).length, 1);
    assert.ok(snapshot.messages.some(row => row.role === 'assistant' && row.text.includes(marker)));
  } finally {
    second.close();
  }
  console.log('Verified actual model streaming, same-session resume from another WebSocket, and one persisted user message after retry.');
}

const mobile = client();
try {
  const ready = await mobile.ready;
  assert.equal(ready.payload.session_authority, true);
  assert.equal((await mobile.rpc('gateway.ping')).pong, true);
  assert.ok((await mobile.rpc('profiles.list')).profiles.some(item => item.name === profile));
  assert.ok(Array.isArray((await mobile.rpc('session.active_list', { profile })).sessions));
  if (mode === '--turn') await exerciseTurn(mobile);
} finally {
  mobile.close();
}
console.log(`Verified ${origin.origin}, DSH profile ${status.value.dsh_profile}, Hermes profile ${profile}, ${sessions.value.sessions.length} visible sessions and ${projects.value.projects.length} projects.`);
