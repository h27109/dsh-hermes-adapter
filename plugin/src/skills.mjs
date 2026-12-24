import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Document, isMap, parseDocument } from 'yaml'
import { SKILL_HTTP } from './routes.mjs'

const MAX_SKILL_BYTES = 512 * 1024
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u
const INVOCATION_FIELDS = ['disable-model-invocation', 'user-invocable']
const BOOLEAN_VALUES = new Set(['true', 'false', 'yes', 'no', 'on', 'off', '1', '0'])
const TRUE_VALUES = new Set(['true', 'yes', 'on', '1'])
const LEGACY_FIELDS = ['disableModelInvocation', 'modelInvocable', 'userInvocable']

const sources = {
  bundled: { category: 'bundled', provenance: 'bundled' },
  'user-dsh': { category: 'general', provenance: 'agent' },
  'user-agents': { category: 'shared', provenance: 'external' },
  custom: { category: 'custom', provenance: 'external' },
}

const emptyHub = new Map([
  ['/api/skills/hub/sources', { featured: [], index_available: false, installed: {}, sources: [] }],
  ['/api/skills/hub/official', { skills: [] }],
  ['/api/skills/hub/search', { installed: {}, results: [], source_counts: {}, timed_out: [] }],
])

function failure(status, message) {
  return Object.assign(new Error(message), { status, httpDetail: message })
}

function skillName(value) {
  if (typeof value !== 'string' || value.trim() !== value || !SKILL_NAME.test(value)) throw failure(400, 'Use a lowercase kebab-case skill name')
  return value
}

function parseSkill(content) {
  if (typeof content !== 'string' || content.includes('\0')) throw failure(400, 'SKILL.md must be UTF-8 text')
  if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw failure(413, 'SKILL.md exceeds 512 KiB')
  const match = FRONTMATTER.exec(content)
  if (!match) throw failure(400, 'SKILL.md requires YAML frontmatter')
  const document = parseDocument(match[1])
  if (document.errors.length || !isMap(document.contents)) throw failure(400, 'SKILL.md has invalid YAML frontmatter')
  let fields
  try {
    fields = document.toJS({ maxAliasCount: 50 })
  } catch {
    throw failure(400, 'SKILL.md has invalid YAML frontmatter')
  }
  if (typeof fields.description !== 'string' || !fields.description.trim()) throw failure(400, 'SKILL.md requires a description')
  for (const field of INVOCATION_FIELDS) {
    if (!Object.hasOwn(fields, field)) continue
    const value = fields[field]
    if (!['boolean', 'number', 'string'].includes(typeof value) || !BOOLEAN_VALUES.has(String(value).toLowerCase())) {
      throw failure(400, `SKILL.md field ${field} requires a boolean`)
    }
  }
  if (LEGACY_FIELDS.some(field => Object.hasOwn(fields, field))) throw failure(400, 'Use the DSH invocation fields in SKILL.md')
  return { document, fields, body: content.slice(match[0].length), eol: match[0].startsWith('---\r\n') ? '\r\n' : '\n' }
}

function formatSkill(document, body, eol = '\n') {
  return `---\n${document.toString({ lineWidth: 0 })}---\n`.replaceAll('\n', eol) + body
}

function publicPath(name) {
  return `/skills/${name}/SKILL.md`
}

// Authorize a resolved DSH catalog path, or the one server-generated create path.
async function managedTarget(files, path, signal, { create = false, grouped = false } = {}) {
  if (!files || typeof path !== 'string' || !isAbsolute(path)) return undefined
  const { fs, root } = files
  const rootInfo = await fs.lstat(root, undefined, signal)
  if (rootInfo?.type !== 'directory' && !(create && rootInfo === undefined)) return undefined
  const base = await fs.resolve(root, { signal })
  const basePath = fs.processPath(base)
  const location = relative(basePath, path)
  const parts = location.split(sep)
  if (parts[0] === '.system' || parts[0] === '..' || isAbsolute(location)) return undefined
  const flat = parts.length === 1 && parts[0].endsWith('.md')
  const bundle = parts.length === 2 && parts[1] === 'SKILL.md'
  const inSet = grouped && parts.length >= 3 && parts.length <= 5 && parts.at(-1) === 'SKILL.md'
  if (!flat && !bundle && !inSet) return undefined
  let directory = basePath
  for (const part of parts.slice(0, -1)) {
    if (inSet && part.startsWith('.')) return undefined
    directory = join(directory, part)
    const parent = await fs.lstat(directory, undefined, signal)
    if (parent?.type !== 'directory' && !(create && parent === undefined)) return undefined
  }
  const entry = await fs.lstat(path, undefined, signal)
  if (create ? entry !== undefined : entry?.type !== 'file') return undefined
  const target = await fs.resolve(path, { signal })
  if (!fs.contains(base, target) || fs.processPath(target) !== path) return undefined
  return { fs, target, version: entry?.version, category: inSet ? parts[0] : undefined }
}

function managedSkill(files, skill, signal) {
  if (skill.source !== 'user-dsh') return undefined
  // The linked Skill Sets provider contributes nested skills to DSH's registry.
  return managedTarget(files, skill.path, signal, { grouped: skill.provider === 'skill-sets' })
}

async function readManaged({ fs, target }, signal) {
  try {
    const bytes = await fs.readBytes(target, signal, MAX_SKILL_BYTES)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    if (error.code === 'FS_TOO_LARGE') throw failure(413, 'SKILL.md exceeds 512 KiB')
    if (error.code === 'FS_NOT_FOUND') throw failure(404, 'Skill no longer exists')
    if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') throw failure(400, 'SKILL.md must be UTF-8 text')
    throw error
  }
}

async function publish({ fs, target, version }, content, signal, create = false) {
  try {
    await fs.writeText(target, content, create ? { kind: 'createIfAbsent' } : { kind: 'replaceIfVersion', version }, signal)
  } catch (error) {
    if (['FS_STALE_VERSION', 'FS_NOT_OBSERVED', 'FS_ALREADY_EXISTS'].includes(error.code)) {
      throw failure(409, 'The skill changed on the Host. Refresh Skills and try again.')
    }
    throw error
  }
}

async function listSkills(registry, files, device, signal) {
  const result = []
  for (const skill of await registry.list()) {
    const { name, description, source, invocation } = skill
    const group = Object.hasOwn(sources, source) ? sources[source] : { category: 'runtime', provenance: 'agent' }
    const row = { ...group, name, description, enabled: invocation.modelInvocable, locked: true, usage: 0 }
    const file = await managedSkill(files, skill, signal)
    if (file) {
      try {
        const { fields } = parseSkill(await readManaged(file, signal))
        if (fields.name !== name) continue
        row.description = fields.description
        row.enabled = !TRUE_VALUES.has(String(fields['disable-model-invocation']).toLowerCase())
        if (file.category) row.category = file.category
        else if (typeof fields.metadata?.category === 'string') row.category = fields.metadata.category
        row.locked = device.skillManagement !== true
      } catch (error) {
        signal?.throwIfAborted()
        // DSH can still advertise a large skill. It is read-only in the App.
        if (error.status !== 413) continue
      }
    }
    result.push(row)
  }
  return result
}

async function createSkill(registry, files, name, body, signal) {
  if (!files) throw failure(503, 'DSH user skill files are unavailable')
  if (name.length > 128) throw failure(400, 'Skill names can contain at most 128 characters')
  const { document, body: instructions, eol } = parseSkill(body.content)
  if (body.category != null && typeof body.category !== 'string') throw failure(400, 'Invalid skill category')
  const category = body.category?.trim() || undefined
  if (category && (category.length > 80 || /[\u0000-\u001f\u007f]/u.test(category))) throw failure(400, 'Invalid skill category')
  document.set('name', name)
  if (category) {
    if (!document.has('metadata')) document.set('metadata', { category })
    else if (isMap(document.get('metadata', true))) document.setIn(['metadata', 'category'], category)
    else throw failure(400, 'SKILL.md metadata must be a map to store a category')
  }
  const content = formatSkill(document, instructions, eol)
  parseSkill(content)
  const { skills, complete } = await registry.snapshot()
  if (skills.some(skill => skill.name === name)) throw failure(409, 'A skill with this name already exists')
  if (!complete) throw failure(409, 'DSH is refreshing its skills. Try again shortly.')
  const { fs, root } = files
  const base = fs.processPath(await fs.resolve(root, { signal }))
  const file = await managedTarget(files, join(base, name, 'SKILL.md'), signal, { create: true })
  if (!file) throw failure(409, 'The DSH skill destination already exists or is unavailable')
  await publish(file, content, signal, true)
  // The App reloads immediately after create. Give the native filesystem watcher
  // a short window to publish the new skill to the same registry the App reads.
  for (const ms of [0, 50, 100, 200, 400, 800]) {
    if (ms) await delay(ms, undefined, { signal })
    if ((await registry.list()).some(skill => skill.name === name)) break
  }
  const message = `Created skill ${name}`
  return { success: true, message, hint: '', path: publicPath(name), skill_md: content, category, _change: { description: message } }
}

export async function skillHttp(dsh, { method, path, query, body, device, signal }) {
  if (emptyHub.has(path) && method === 'GET') return emptyHub.get(path)
  if (!SKILL_HTTP.get(path)?.has(method)) return undefined
  if (path.startsWith('/api/skills/hub/')) {
    throw failure(method === 'GET' ? 404 : 409, 'This DSH profile has no Hermes Skill Hub')
  }
  if (method !== 'GET' && device.skillManagement !== true) throw failure(403, 'This device cannot manage DSH skills')
  if (!dsh.withProfileSkills) throw failure(503, 'DSH skill registry is unavailable')
  const files = dsh.skillFiles?.()
  return dsh.withProfileSkills(signal, async registry => {
    if (path === '/api/skills' && method === 'GET') return listSkills(registry, files, device, signal)
    const name = skillName(method === 'GET' ? query.get('name') : body?.name)
    if (method === 'POST') return createSkill(registry, files, name, body, signal)
    const skill = (await registry.list()).find(row => row.name === name)
    if (!skill) throw failure(404, 'Skill not found')
    const file = await managedSkill(files, skill, signal)
    if (method === 'GET') {
      if (file) return { content: await readManaged(file, signal), name, path: publicPath(name) }
      const definition = await registry.get(name)
      if (!definition) throw failure(404, 'Skill not found')
      const document = new Document({ name, description: definition.description,
        ...(definition.whenToUse && { whenToUse: definition.whenToUse }),
        ...(!definition.invocation.modelInvocable && { 'disable-model-invocation': true }),
        ...(!definition.invocation.userInvocable && { 'user-invocable': false }),
      })
      const content = formatSkill(document, `\n${definition.content}\n`)
      if (Buffer.byteLength(content) > MAX_SKILL_BYTES) throw failure(413, 'SKILL.md exceeds 512 KiB')
      return { content, name, path: publicPath(name) }
    }
    if (!file) throw failure(403, 'Only skills in the DSH user skills directory can be changed here')
    const current = await readManaged(file, signal)
    const parsed = parseSkill(current)
    if (parsed.fields.name !== name) throw failure(409, 'The skill changed on the Host. Refresh Skills and try again.')
    if (path === '/api/skills/toggle') {
      if (typeof body.enabled !== 'boolean') throw failure(400, 'An enabled boolean is required')
      if (body.enabled) parsed.document.delete('disable-model-invocation')
      else parsed.document.set('disable-model-invocation', true)
      const content = formatSkill(parsed.document, parsed.body, parsed.eol)
      if (content !== current) await publish(file, content, signal)
      return { name, enabled: body.enabled, ok: true }
    }
    if (parseSkill(body.content).fields.name !== name) throw failure(400, 'The SKILL.md name must match the skill being edited')
    if (body.content !== current) await publish(file, body.content, signal)
    const message = `Saved skill ${name}`
    return { success: true, message, path: publicPath(name), _change: { description: message } }
  })
}
