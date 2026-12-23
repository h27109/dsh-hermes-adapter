// Hermes calls the cron REST API for its Routines list and detail screens.
// DSH keeps richer recurrence rules and destination metadata in its Schedule Service.
function scheduleTiming(task) {
  switch (task.kind) {
    case 'after':
    case 'at':
      return { kind: 'once', run_at: task.scheduledAt, display: task.scheduledAt }
    case 'every': {
      const display = `Every ${task.everySeconds} seconds`
      return task.everySeconds % 60 === 0
        ? { kind: 'interval', minutes: task.everySeconds / 60, display }
        : { kind: 'every', display }
    }
    case 'daily':
      return { kind: 'daily', display: `Daily ${task.time} (${task.timeZone})` }
    case 'weekly':
      return { kind: 'weekly', display: `Weekly [${task.weekdays.join(', ')}] ${task.time} (${task.timeZone})` }
    case 'cron':
      return { kind: 'cron', expr: task.expression, display: `${task.expression} (${task.timeZone})` }
    case 'rrule':
      return { kind: 'rrule', display: task.rrule }
    default:
      return { kind: task.kind, display: task.scheduledAt }
  }
}

function cronJob(task, profile, isDefaultProfile) {
  const schedule = scheduleTiming(task)
  const state = task.executionActive ? 'running' : { active: 'scheduled', paused: 'paused', ended: 'completed' }[task.status]
  return {
    id: task.id,
    name: task.title,
    prompt: task.prompt,
    profile,
    profile_name: profile,
    hermes_home: `/profiles/${profile}`,
    is_default_profile: isDefaultProfile,
    enabled: task.status === 'active',
    state,
    schedule,
    schedule_display: schedule.display,
    created_at: task.createdAt ?? null,
    next_run_at: task.status === 'active' ? task.scheduledAt : null,
    last_run_at: task.lastDelivery?.deliveredAt ?? null,
    scheduler_heartbeat_age_s: null,
    skill: null,
    skills: [],
    deliver: 'local',
    attach_to_session: task.target?.kind === 'session',
    workdir: task.target?.create?.cwd ?? null,
  }
}

export async function scheduleHttp(dsh, args, canDeliverSession) {
  const { method, path, profile, isDefaultProfile, signal, device } = args
  if (method !== 'GET') return undefined
  const visible = task => device?.workspaceIds === undefined || (task.target?.kind === 'session'
    && canDeliverSession?.(task.target.sessionId, args) === true)
  if (path === '/api/cron/jobs') {
    const tasks = await dsh.call('schedule', 'catalog', {}, signal)
    return tasks.filter(visible).map(task => cronJob(task, profile, isDefaultProfile))
  }
  const match = /^\/api\/cron\/jobs\/([^/]+)$/.exec(path)
  if (!match) return undefined
  const task = await dsh.call('schedule', 'view', { request: { id: decodeURIComponent(match[1]) } }, signal)
  return task.code === 'schedule_not_found' || !visible(task) ? undefined : cronJob(task, profile, isDefaultProfile)
}
