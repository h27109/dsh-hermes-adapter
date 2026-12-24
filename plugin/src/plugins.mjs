import { PLUGIN_HTTP, PLUGIN_RPC } from './routes.mjs';

function pluginError(message, rpcCode = -32010, status = 400) {
  return Object.assign(new Error(message), { rpcCode, status });
}

const changeErrors = new Map([
  ['already-installed', 'This DSH bundle is already installed.'],
  ['bundle-in-use', 'Another DSH bundle depends on this bundle.'],
  ['incompatible-version', 'This bundle is incompatible with the running DSH version.'],
  ['invalid-spec', 'DSH did not recognize the package specification.'],
  ['not-bundle', 'This package does not contain a DSH bundle.'],
  ['unsupported-platform', 'This bundle does not support the DSH Host platform.'],
]);

function changeReceipt(result) {
  if (result.pendingBuilds?.length) {
    throw pluginError('Review the required package build scripts in DSH Plugins.');
  }
  switch (result.application) {
    case 'applied':
    case 'restart-required':
      return { ok: true, unchanged: !result.changed, restart_required: result.application === 'restart-required' };
    case 'overridden':
      throw pluginError('The saved change is overridden by the DSH profile configuration.');
    case 'cancelled':
      throw pluginError('The DSH plugin operation was cancelled.');
    default:
      throw pluginError(changeErrors.get(result.error?.code) ?? 'DSH could not apply the plugin change. Check DSH Plugins for details.');
  }
}

const npmSpec = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)?$/u;
const githubSpec = /^(?:github:|https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+)(\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*)?\/?$/u;

function bundleSpec(identifier) {
  if (typeof identifier === 'string' && identifier.length <= 256) {
    const spec = identifier.trim();
    if (npmSpec.test(spec)) return spec;
    const match = githubSpec.exec(spec);
    if (match) {
      const [, owner, repo, subdir] = match;
      const name = repo.replace(/\.git$/u, '');
      if (name && name !== '.' && name !== '..') return `github:${owner}/${name}${subdir ? `#path:${subdir}` : ''}`;
    }
  }
  throw pluginError('Enter an npm package name, a GitHub repository, or owner/repository/subfolder.', -32602);
}

function visibleBundles(bundles) {
  return bundles.filter(bundle => bundle.installed || bundle.enabled);
}

function enabled(bundle) {
  return bundle.enabled && !bundle.error ? 'enabled' : 'disabled';
}

function descriptionFor(bundle, acceptLanguage) {
  const description = bundle.meta?.description;
  if (typeof description === 'string') return description;
  for (const preference of acceptLanguage?.split(',') ?? []) {
    const [locale] = preference.trim().split(';');
    const language = locale.split('-')[0];
    const text = description?.[locale] ?? description?.[language];
    if (typeof text === 'string') return text;
  }
  return description?.en ?? bundle.description ?? '';
}

export function createPlugins(getPluginManager, adapterName) {
  function managerForRequest() {
    const manager = getPluginManager();
    if (!manager) throw pluginError('DSH plugin management is unavailable.', -32053, 503);
    return manager;
  }

  function canManage(bundle) {
    return bundle.installed === true && bundle.name !== adapterName && !bundle.readOnlyReason;
  }

  return {
    async http({ method, path, device, acceptLanguage, signal }) {
      if (method !== 'GET' || !PLUGIN_HTTP.has(path)) return;
      if (path === '/api/dashboard/plugins') return [];
      const bundles = visibleBundles(await managerForRequest().listBundles());
      signal?.throwIfAborted();
      return {
        orphan_dashboard_plugins: [],
        providers: { context_engine: '', context_options: [], memory_options: [], memory_provider: '' },
        plugins: bundles.map(bundle => ({
          auth_command: '',
          auth_required: false,
          can_remove: device.pluginManagement === true && canManage(bundle) && bundle.removable === true,
          can_update_git: false,
          dashboard_manifest: null,
          description: descriptionFor(bundle, acceptLanguage),
          has_dashboard_manifest: false,
          name: bundle.name,
          path: '',
          removed_reason: null,
          runtime_status: enabled(bundle),
          source: bundle.installed ? 'user' : 'bundled',
          user_hidden: false,
          version: bundle.version ?? '',
        })),
      };
    },
    async rpc({ method, params, signal }) {
      if (!PLUGIN_RPC.has(method)) return;
      const manager = managerForRequest();
      const action = method === 'plugins.list' ? 'list' : params?.action ?? 'list';
      if (action === 'list') {
        const bundles = visibleBundles(await manager.listBundles());
        signal?.throwIfAborted();
        const userCount = bundles.filter(bundle => bundle.installed).length;
        return {
          user_count: userCount,
          bundled_count: bundles.length - userCount,
          plugins: bundles.map(bundle => ({
            name: bundle.name, key: bundle.name, version: bundle.version ?? '', description: descriptionFor(bundle),
            source: bundle.installed ? 'user' : 'bundled', status: enabled(bundle), portable: false, install_dir: '',
            has_desktop_half: false, servers: [],
          })),
        };
      }
      if (action === 'install') {
        if (params.force === true) throw pluginError('Use DSH Plugins to replace an existing installation.', -32602);
        if (params.enable !== undefined && typeof params.enable !== 'boolean') {
          throw pluginError('Enable after install must be a boolean.', -32602);
        }
        const spec = bundleSpec(params.identifier ?? params.repo);
        signal?.throwIfAborted();
        const result = await manager.installBundle(spec, { enabled: params.enable ?? true });
        const receipt = changeReceipt(result);
        const name = result.bundle ?? result.target;
        // Hermes 1.0.0 queues a gateway restart for every nonempty plugin_name.
        return { ...receipt, name, enabled: result.enabled, ...(receipt.restart_required && { plugin_name: name }) };
      }
      if (action !== 'toggle' && action !== 'remove') {
        throw pluginError('This plugin action is unavailable in Hermes. Use DSH Plugins.', -32602);
      }
      if (typeof params.name !== 'string' || !params.name || (action === 'toggle' && typeof params.enable !== 'boolean')) {
        throw pluginError('A DSH bundle name and, for toggles, a boolean enable value are required.', -32602);
      }
      const bundle = (await manager.listBundles()).find(bundle => bundle.name === params.name);
      if (!bundle) throw pluginError('DSH bundle not found.', -32004);
      if (!canManage(bundle) || (action === 'remove' && !bundle.removable)) {
        throw pluginError('This bundle is managed in DSH Plugins.', -32003, 403);
      }
      signal?.throwIfAborted();
      if (action === 'remove') return { ...changeReceipt(await manager.removeBundle(bundle.name)), name: bundle.name };
      const result = await manager.setBundleEnabled(bundle.name, params.enable);
      return { ...changeReceipt(result), name: bundle.name, enabled: result.enabled ?? params.enable };
    },
  };
}
