export const SESSION_ATTACH_METHODS = ['session.create', 'session.resume', 'session.activate']
export const SESSION_RESUME_METHODS = SESSION_ATTACH_METHODS.slice(1)
export const SESSION_CONFLICT_REASONS = new Set(['revision_conflict', 'stale_generation', 'session_busy'])
