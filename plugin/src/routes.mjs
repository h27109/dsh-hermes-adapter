export const SESSION_ATTACH_METHODS = ['session.create', 'session.resume', 'session.activate']
export const SESSION_RESUME_METHODS = SESSION_ATTACH_METHODS.slice(1)
export const SESSION_CONFLICT_REASONS = new Set(['revision_conflict', 'stale_generation', 'session_busy'])

export const PLUGIN_HTTP = new Set(['/api/dashboard/plugins', '/api/dashboard/plugins/hub'])
export const PLUGIN_RPC = new Set(['plugins.list', 'plugins.manage'])

export const SKILL_HTTP = new Map([
  ['/api/skills', new Set(['GET', 'POST'])],
  ['/api/skills/content', new Set(['GET', 'PUT'])],
  ['/api/skills/toggle', new Set(['PUT'])],
  ['/api/skills/hub/sources', new Set(['GET'])],
  ['/api/skills/hub/official', new Set(['GET'])],
  ['/api/skills/hub/search', new Set(['GET'])],
  ['/api/skills/hub/preview', new Set(['GET'])],
  ['/api/skills/hub/scan', new Set(['GET'])],
  ['/api/skills/hub/install', new Set(['POST'])],
  ['/api/skills/hub/uninstall', new Set(['POST'])],
  ['/api/skills/hub/update', new Set(['POST'])],
])
