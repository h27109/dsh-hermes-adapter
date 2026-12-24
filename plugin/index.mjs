import z from '@deepseek-ai/schemastery';
import manifest from './package.json' with { type: 'json' };
import { createApprovals } from './src/approvals.mjs';
import { createConversations } from './src/conversations.mjs';
import { createDevices } from './src/devices.mjs';
import { createDshClient } from './src/dsh-client.mjs';
import { startHermesServer } from './src/hermes-server.mjs';
import { createProfileRouter } from './src/profiles.mjs';
import { createModels } from './src/models.mjs';
import { networkModes, resolveNetwork } from './src/network.mjs';
import { createPlugins } from './src/plugins.mjs';
import { createProviders } from './src/providers.mjs';
import { scheduleHttp } from './src/schedules.mjs';
import { skillHttp } from './src/skills.mjs';
import { createWorkspaces } from './src/workspaces.mjs';

export const inject = ['webServer', 'connection', 'sessionController', 'workspaceController', 'workingDirectory', 'credentials'];

const profileConfig = z.object({
  label: z.string(),
  backend: z.union([z.const('local'), z.const('remote')]).default('local'),
  expectedDshProfile: z.string(),
  endpoint: z.string(),
  instanceId: z.string(),
  upstreamProfile: z.string(),
  credentialRef: z.string(),
  readOnlyCredentialRef: z.string(),
});

export const Config = z.object({
  networkMode: z.union(networkModes.map(mode => z.const(mode))).description('loopback for local use, lan for a private LAN IP, tailscale for a Tailscale IP, proxy for a loopback reverse proxy or tunnel. When omitted, publicUrl selects proxy; otherwise loopback.'),
  listen: z.object({
    host: z.string().default('127.0.0.1').description('Exact IP address to listen on, matching the selected networkMode.'),
    port: z.number().default(9132).description('Hermes HTTP and WebSocket listener port.'),
  }).default({}),
  publicUrl: z.string().description('Client-facing HTTP or HTTPS origin. Required for proxy mode; optional HTTP hostname for direct access.'),
  instanceId: z.string(),
  defaultProfile: z.string().default('office'),
  profiles: z.dict(profileConfig).default({ office: { label: 'Office', backend: 'local' } }),
  devices: z.array(z.object({
    id: z.string().required(),
    credentialRef: z.string(),
    profiles: z.array(z.string()),
    approvals: z.boolean().default(false),
    modelManagement: z.boolean().default(false),
    skillManagement: z.boolean().default(false).description('Allows this device to create, edit, and toggle user DSH skills for its authorized profiles.'),
    pluginManagement: z.boolean().default(false).description('Allows this trusted device to install, enable, disable, and remove bundles for its authorized DSH profiles.'),
    workspaceAccess: z.dict(z.array(z.string().required())).default(null).description('Workspace IDs allowed per Hermes profile. An empty array grants no workspace access.'),
    relay: z.boolean().default(false).description('Allows a dedicated trusted adapter credential to relay mobile device identities and access restrictions.'),
  })).default([{ id: 'android', profiles: ['office'], approvals: true, modelManagement: true }]),
  workspaceRoots: z.array(z.string()).default([]),
  defaultWorkspace: z.string().default('').description('Default DSH workspace ID, unique title or authorized absolute directory for Office and new chats.'),
});

export function createLocalBackend({ dsh, workspaceRoots, defaultWorkspace, logger, blockedRefs = [], getPluginManager = () => undefined }) {
  const workspace = createWorkspaces({ dsh, roots: workspaceRoots, defaultWorkspace, logger });
  const approvals = createApprovals({ dsh, logger, canDeliverSession: workspace.canDeliverSession });
  const conversations = createConversations({ dsh, workspace, logger, interactions: approvals });
  const models = createModels({ dsh, authorizeSession: workspace.authorizeSession, logger });
  const providers = createProviders({ dsh, logger, blockedRefs });
  const plugins = createPlugins(getPluginManager, manifest.name);
  return {
    modelSummary: () => dsh.defaultModelSelection?.(),
    canonicalSession: args => conversations.canonicalSession(args),
    async http(args) {
      const model = await models.http(args);
      if (model !== undefined) return model;
      const provider = await providers.http(args);
      if (provider !== undefined) return provider;
      const skill = await skillHttp(dsh, args);
      if (skill !== undefined) return skill;
      const plugin = await plugins.http(args);
      if (plugin !== undefined) return plugin;
      const schedule = await scheduleHttp(dsh, args, workspace.canDeliverSession);
      if (schedule !== undefined) return schedule;
      const conversation = await conversations.http(args);
      return conversation === undefined ? workspace.http(args) : conversation;
    },
    async rpc(args) {
      const { connection, device, profile } = args;
      if (device.approvals === true && connection) approvals.attach(connection, device, profile);
      const plugin = await plugins.rpc(args);
      if (plugin !== undefined) return plugin;
      const interaction = await approvals.rpc(args);
      if (interaction !== undefined) return interaction;
      const model = await models.rpc(args);
      if (model !== undefined) return model;
      const result = await conversations.rpc(args);
      return result === undefined ? workspace.rpc(args) : result;
    },
    async close() {
      await Promise.allSettled([conversations.close?.(), workspace.close?.(), approvals.close?.(), models.close?.(), providers.close?.()]);
    },
  };
}

export async function apply(ctx, config) {
  const logger = ctx.logger;
  const profileContext = ctx.get('profileContext');
  const dshProfile = profileContext?.name;
  const network = resolveNetwork({ ...config.listen, networkMode: config.networkMode, publicUrl: config.publicUrl });
  const localProfiles = Object.values(config.profiles).filter(profile => profile.backend === 'local');
  if (localProfiles.length !== 1) throw new Error('Exactly one Hermes profile must use the current DSH Host');
  if (localProfiles[0].expectedDshProfile && localProfiles[0].expectedDshProfile !== dshProfile) {
    throw new Error('The configured Hermes profile targets a different DSH profile');
  }
  for (const device of config.devices) {
    if (device.relay && !device.credentialRef) throw new Error('A Hermes relay device requires a dedicated credential reference');
    for (const profile of Object.keys(device.workspaceAccess ?? {})) {
      if (!Object.hasOwn(config.profiles, profile) || (device.profiles && !device.profiles.includes(profile))) {
        throw new Error(`Workspace access for device ${device.id} names an unavailable profile`);
      }
    }
  }
  const resolveCredential = async ref => (await ctx.credentials.resolve(ref))?.value;
  const devices = createDevices({ dir: profileContext?.dir, devices: config.devices, resolveCredential });
  const dsh = createDshClient({ ctx, logger });
  let local;
  let router;
  let listener;
  let rotationTimer;
  const close = async () => {
    clearInterval(rotationTimer);
    const closing = [listener?.close(), router ? router.close() : local?.close(), dsh.close()];
    await Promise.allSettled(closing);
  };
  try {
    const blockedRefs = [...config.devices.map(device => device.credentialRef),
      ...Object.values(config.profiles).flatMap(profile => [profile.credentialRef, profile.readOnlyCredentialRef])].filter(Boolean);
    local = createLocalBackend({ dsh, workspaceRoots: config.workspaceRoots, defaultWorkspace: config.defaultWorkspace,
      logger, blockedRefs, getPluginManager: () => ctx.get('pluginManager') });
    router = createProfileRouter({ profiles: config.profiles, defaultProfile: config.defaultProfile, local, resolveCredential, logger });
    listener = await startHermesServer({
      host: network.host,
      port: network.port,
      networkMode: network.mode,
      publicUrl: network.origin,
      instanceId: config.instanceId || `dsh-${dshProfile || 'web'}`,
      adapterVersion: manifest.version,
      dshProfile,
      authenticate: devices.authenticate,
      router,
      logger,
    });
    let checking = false;
    rotationTimer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        for (const { deviceId, cutoff } of await devices.changed()) listener.disconnect(deviceId, cutoff);
      } catch {
        logger?.warn('Hermes credential refresh failed');
      } finally {
        checking = false;
      }
    }, 5_000);
    rotationTimer.unref?.();
    ctx.effect(() => close, 'hermes-adapter');
    logger?.info(`Hermes adapter (${network.mode}) listening on ${network.host}:${listener.address.port}`);
  } catch (error) {
    await close();
    throw error;
  }
}
