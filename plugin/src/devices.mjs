import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const forwardedIdPattern = /^relay:[a-f0-9]{64}$/;
export const isForwardedDeviceId = id => forwardedIdPattern.test(id);
const fingerprint = value => typeof value === 'string' && tokenPattern.test(value) ? createHash('sha256').update(value).digest() : null;
const equals = (left, right) => left && right ? timingSafeEqual(left, right) : left === right;

async function readLocalToken(dir) {
  if (!dir || constants.O_NOFOLLOW === undefined) return undefined;
  try {
    const file = await open(join(dir, 'hermes-adapter.token'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 256 || (info.mode & 0o077) !== 0) return undefined;
      if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return undefined;
      const buffer = Buffer.alloc(257);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead > 256) return undefined;
      return buffer.subarray(0, bytesRead).toString('utf8').trim();
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

export function createDevices({ dir, devices, resolveCredential }) {
  const ids = new Set(devices.map(device => device.id));
  if (ids.size !== devices.length || devices.filter(device => !device.credentialRef).length > 1) {
    throw new Error('Device IDs must be unique and only one device can use the profile-local token');
  }
  if (devices.some(device => isForwardedDeviceId(device.id))) {
    throw new Error('This device ID format is reserved for forwarded devices');
  }
  const observations = new Map();
  const cutoffs = new Map();
  let refresh;

  async function load() {
    const next = new Map();
    for (const device of devices) {
      const value = device.credentialRef
        ? await Promise.resolve().then(() => resolveCredential(device.credentialRef)).catch(() => undefined)
        : await readLocalToken(dir);
      const digest = fingerprint(value);
      const previous = observations.get(device.id);
      const changed = previous && !equals(previous.digest, digest);
      const generation = changed ? previous.generation + 1 : (previous?.generation ?? 1);
      if (changed) cutoffs.set(device.id, generation);
      const observation = { digest, generation };
      observations.set(device.id, observation);
      next.set(device.id, observation);
    }
    return next;
  }

  function current() {
    refresh ??= load().finally(() => { refresh = undefined; });
    return refresh;
  }

  return {
    async authenticate(token) {
      const incoming = fingerprint(token);
      if (!incoming) return null;
      const stored = await current();
      const matches = devices.filter(device => equals(stored.get(device.id).digest, incoming));
      if (matches.length !== 1) return null;
      const { id, profiles, approvals, modelManagement, skillManagement, pluginManagement, workspaceAccess, relay } = matches[0];
      return Object.defineProperty({
        id, profiles, approvals: approvals === true, modelManagement: modelManagement === true,
        ...(skillManagement === true ? { skillManagement: true } : {}),
        ...(pluginManagement === true ? { pluginManagement: true } : {}),
        ...(workspaceAccess == null ? {} : { workspaceAccess }),
        ...(relay === undefined ? {} : { relay: relay === true }),
      }, 'generation', { value: stored.get(id).generation });
    },
    async changed() {
      await current();
      const changed = [...cutoffs].map(([deviceId, cutoff]) => ({ deviceId, cutoff }));
      cutoffs.clear();
      return changed;
    },
  };
}
