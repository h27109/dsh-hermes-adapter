import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDevices } from '../src/devices.mjs';

const oldToken = 'A'.repeat(43);
const newToken = 'B'.repeat(43);

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hermes-device-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { dir, filename: join(dir, 'hermes-adapter.token') };
}

test('a profile-local device token authenticates with the configured grants and rotates', async t => {
  const { dir, filename } = await fixture(t);
  const devices = createDevices({
    dir,
    devices: [{ id: 'android', profiles: ['office'], approvals: true, modelManagement: true }],
    resolveCredential: async () => undefined,
  });
  await writeFile(filename, `${oldToken}\n`, { mode: 0o600 });
  const before = await devices.authenticate(oldToken);
  assert.deepEqual(before, { id: 'android', profiles: ['office'], approvals: true, modelManagement: true });
  assert.equal(JSON.stringify(before).includes('generation'), false);
  await writeFile(filename, `${newToken}\n`);
  const after = await devices.authenticate(newToken);
  assert.ok(after.generation > before.generation);
  assert.deepEqual(await devices.changed(), [{ deviceId: 'android', cutoff: after.generation }]);
  assert.deepEqual(await devices.changed(), []);
  assert.equal(await devices.authenticate(oldToken), null);
  assert.equal((await devices.authenticate(newToken)).generation, after.generation);
});

test('revocation and re-enable before a poll report only the newest cutoff for the changed device', async () => {
  let credential = oldToken;
  const devices = createDevices({
    devices: [{ id: 'phone', credentialRef: 'phone-ref' }, { id: 'other', credentialRef: 'other-ref' }],
    resolveCredential: ref => ref === 'phone-ref' ? credential : newToken,
  });
  const original = await devices.authenticate(oldToken);
  const other = await devices.authenticate(newToken);
  credential = undefined;
  assert.equal(await devices.authenticate(oldToken), null);
  credential = oldToken;
  const restored = await devices.authenticate(oldToken);
  assert.ok(restored.generation > original.generation);
  assert.deepEqual(await devices.changed(), [{ deviceId: 'phone', cutoff: restored.generation }]);
  assert.equal((await devices.authenticate(newToken)).generation, other.generation);
});

test('configured credentials cannot claim the forwarded device namespace', () => {
  assert.throws(() => createDevices({ devices: [{ id: `relay:${'a'.repeat(64)}` }] }), /reserved/);
});

test('missing, shared-readable, and symlinked tokens do not authenticate', async t => {
  const { dir, filename } = await fixture(t);
  const devices = createDevices({ dir, devices: [{ id: 'android' }], resolveCredential: async () => undefined });
  assert.equal(await devices.authenticate(oldToken), null);
  const target = join(dir, 'other');
  await writeFile(target, oldToken, { mode: 0o600 });
  await symlink(target, filename);
  assert.equal(await devices.authenticate(oldToken), null);
  await rm(filename);
  await writeFile(filename, oldToken, { mode: 0o600 });
  await chmod(filename, 0o644);
  assert.equal(await devices.authenticate(oldToken), null);
});

test('matching more than one device does not grant a caller either identity', async () => {
  const devices = createDevices({
    devices: [{ id: 'first', credentialRef: 'first-ref' }, { id: 'second', credentialRef: 'second-ref' }],
    resolveCredential: async () => oldToken,
  });
  assert.equal(await devices.authenticate(oldToken), null);
});
