// Desk operations for one record directory: mode, timeline, deletion, and path checks.
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { realpath } from 'node:fs/promises'
import { withFileLock, writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { openArchive, recordId } from './archive.mjs'
import { createDrafter, planMerge, planSplit, redact } from './draft.mjs'

const fileOptions = { mode: 0o600, dirMode: 0o700 }
const modes = new Set(['off', 'title', 'detail'])
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function validateRecordRoot(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || candidate.trim() === '' || candidate.includes('\0'))
    throw new Error('choose a record directory')
  const absolute = platform === 'win32'
    ? /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\')
    : candidate.startsWith('/')
  if (!absolute) throw new Error('choose an absolute record directory')
  const parts = candidate.split(/[\\/]/).filter(Boolean)
  if (parts.some(part => part === '..')) throw new Error('record path leaves the chosen directory')
  if (platform === 'win32') {
    parts.forEach((part, index) => {
      if (index === 0 && /^[A-Za-z]:$/.test(part)) return
      if (/[<>:"|?*]/.test(part) || reserved.test(part.replace(/\..*$/, '')))
        throw new Error('windows path is not a usable record directory')
    })
  }
  return candidate
}

function clip(text) {
  const clean = redact(text).text.replace(/\s+/g, ' ').trim()
  return Array.from(clean).slice(0, 48).join('') || '未命名记录'
}

export async function openDesk(directory, scope, options = {}) {
  const root = await realpath(resolve(directory))
  validateRecordRoot(root, process.platform)
  const scopeKey = { user: scope.user, workspace: scope.workspace, environment: scope.environment }
  const stateDirectory = join(root, '.state')
  await mkdir(join(stateDirectory, 'excerpts'), { recursive: true, mode: 0o700 })
  await mkdir(join(stateDirectory, 'drafts'), { recursive: true, mode: 0o700 })
  const settingsFile = join(stateDirectory, 'desk-' + createHash('sha256').update(JSON.stringify(scopeKey)).digest('hex').slice(0, 16) + '.json')

  let queue
  const archive = createDrafter({
    scope: scopeKey,
    transcript: async event => {
      const recording = await mode()
      const source = recording === 'off' ? null : await options.readTurn?.(scopeKey, event)
      return source ? safeTranscript(source, recording, false) : null
    },
    readTask: id => queue.repository.read(id),
  })
  queue = await openArchive(root, scopeKey, { archive, enabledAt: options.enabledAt })

  async function loadSettings() {
    try { return JSON.parse(await readFile(settingsFile, 'utf8')) }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      return {
        version: 1,
        enabled: options.enabled !== false,
        workspaces: { ...(options.workspaces ?? {}) },
        onceFresh: {},
      }
    }
  }
  function updateSettings(change) {
    return withFileLock(settingsFile, async () => {
      const settings = await loadSettings()
      change(settings)
      await writeFileAtomic(settingsFile, JSON.stringify(settings) + '\n', fileOptions)
      return settings
    }, { waitMs: 10_000 })
  }
  async function mode() {
    const settings = await loadSettings()
    if (!settings.enabled) return 'off'
    return settings.workspaces[scopeKey.workspace] ?? 'off'
  }
  function safeTranscript(transcript, recording, fresh) {
    const question = redact(transcript.question ?? '').text
    if (recording === 'title') return { question: clip(question), actions: [], assistant: '', fresh }
    return {
      delivery: transcript.delivery === true,
      verified: transcript.verified === false ? false : undefined,
      question,
      assistant: redact(transcript.assistant ?? '').text,
      actions: (transcript.actions ?? []).map(action => ({ ok: action.ok === true ? true : action.ok === false ? false : null })),
      fresh: fresh === true || transcript.fresh === true,
    }
  }
  async function putRecord(record, version) {
    return queue.repository.put(
      { header: record.header, body: record.body },
      version,
      { generated: record.generated, fields: record.fields ?? [] },
    )
  }

  return {
    repository: queue.repository,
    root,
    async resume() { if (await mode() !== 'off') await queue.drain() },
    mode,
    setEnabled(enabled) { return updateSettings(settings => { settings.enabled = enabled === true }) },
    setWorkspace(name, recording) {
      if (!modes.has(recording)) throw new Error('unknown recording mode')
      return updateSettings(settings => { settings.workspaces[name] = recording })
    },
    async startNew(sessionId) {
      await updateSettings(settings => { settings.onceFresh[sessionId] = true })
    },
    async capture(event, transcript) {
      const recording = await mode()
      if (recording === 'off') return { status: 'disabled' }
      const settings = await loadSettings()
      const fresh = settings.onceFresh?.[event.sessionId] === true
      const accepted = await queue.accept(event, transcript ? safeTranscript(transcript, recording, fresh) : undefined)
      if (accepted.status === 'queued') {
        if (fresh) await updateSettings(current => { delete current.onceFresh[event.sessionId] })
        await queue.drain()
        if (recording === 'detail' && transcript) {
          const task = (await queue.repository.list()).find(row => row.header.kind === 'task' && row.header.facts?.some(fact => fact.evidence.includes(recordId('evidence', scopeKey, event))))
          if (task) await writeFileAtomic(
            join(stateDirectory, 'excerpts', task.header.id + '.json'),
            JSON.stringify({ text: redact(transcript.question ?? '').text }) + '\n',
            fileOptions,
          )
        }
      }
      return { ...accepted, mode: recording }
    },
    async timeline() {
      const rows = await queue.repository.list()
      const drafts = (await queue.repository.ownedDrafts()).map(path => basename(path))
      return {
        tasks: rows.filter(row => row.header.kind === 'task').sort((a, b) => a.header.date.localeCompare(b.header.date) || a.header.id.localeCompare(b.header.id)).map(row => ({
          id: row.header.id, title: row.header.title, status: row.header.status, path: row.path,
          pending: row.header.status === 'pending', session: row.header.session ?? null,
        })),
        drafts,
        diagnostics: await queue.repository.diagnostics(),
      }
    },
    async openPath(id) {
      const row = await queue.repository.read(id)
      if (!row) return null
      return row.path
    },
    async complete(id) {
      const row = await queue.repository.read(id)
      if (!row) throw new Error('missing task')
      const fact = { claim: '用户结束了这项任务。', state: 'pending', evidence: [], asOf: row.header.date, scope: scopeKey }
      return putRecord({
        header: { ...row.header, status: 'completed', facts: [...(row.header.facts ?? []), fact] },
        body: row.body, fields: ['status', 'facts'],
      }, row.version)
    },
    async merge(primaryId, secondaryId, date) {
      const primary = await queue.repository.read(primaryId)
      const secondary = await queue.repository.read(secondaryId)
      const [kept, cancelled] = planMerge(scopeKey, primary, secondary, date)
      await putRecord(kept, primary.version)
      await putRecord(cancelled, secondary.version)
      await linkEvidence(queue.repository, kept.header)
      return { primary: primaryId, cancelled: secondaryId }
    },
    async split(id, evidenceIds, title, date) {
      const task = await queue.repository.read(id)
      const [staying, created] = planSplit(scopeKey, task, evidenceIds, title, date)
      await putRecord(staying, task.version)
      const saved = await putRecord(created, null)
      await linkEvidence(queue.repository, created.header)
      return { created: created.header.id, version: saved.version }
    },
    async remember({ text, evidenceId, explicit }) {
      if (explicit !== true) return { status: 'declined' }
      const id = 'preference-' + createHash('sha256').update(redact(text).text).digest('hex').slice(0, 8)
      const date = new Date().toISOString().slice(0, 10)
      return putRecord({
        header: {
          version: 1, kind: 'preference', id, title: clip(text), scope: scopeKey, date, evidence: [evidenceId],
        },
        body: '## 我的补充\n\n', generated: redact(text).text + '\n', fields: ['title', 'date', 'evidence'],
      }, null)
    },
    async removeRecord(id) {
      const rows = await queue.repository.list()
      const affectedTopics = rows.filter(row => row.header.kind === 'topic' && (row.header.tasks ?? []).includes(id)).map(row => row.header.id)
      await queue.repository.remove(id)
      await rm(join(stateDirectory, 'excerpts', id + '.json'), { force: true })
      for (const path of await queue.repository.ownedDrafts(id)) await rm(path, { force: true })
      return {
        affectedTopics,
        notice: '删除的是个人记录中的这篇笔记、它的摘录缓存和待审稿。已经进入会话日志的文字仍按会话自己的保留规则留存。',
      }
    },
  }
}

async function linkEvidence(repository, header) {
  const ids = [...new Set((header.facts ?? []).flatMap(fact => fact.evidence ?? []))]
  for (const id of ids) {
    const row = await repository.read(id)
    if (!row || row.header.kind !== 'evidence') continue
    const tasks = [...new Set([...(row.header.tasks ?? []), header.id])]
    await repository.put({ header: { ...row.header, tasks }, body: row.body }, row.version, { fields: ['tasks'] })
  }
}
