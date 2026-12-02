// Host-side Markdown storage for an explicitly selected, user-owned directory.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { withFileLock, writeFileAtomic } from '../../packages/util/atomic-write/src/index.ts'
import { formatRecord, parseRecord, recordPath } from './protocol.mjs'

const hash = text => createHash('sha256').update(text).digest('hex')
const options = { mode: 0o600, dirMode: 0o700 }
const safeId = /^(task|table|metric|topic|preference|evidence)-[a-z0-9]{4,64}$/
const sameScope = (a, b) => ['user', 'workspace', 'environment'].every(k => a[k] === b[k])
const start = '<!-- mydsh:generated -->'
const end = '<!-- /mydsh:generated -->'

async function stat(path) {
  try { return await lstat(path) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
}

// Only this marked block belongs to the generator. All other text belongs to the user.
function mergeBody(body, generated) {
  if (typeof generated !== 'string' || generated.includes(start) || generated.includes(end))
    throw new Error('invalid generated text')
  const block = start + '\n' + generated + '\n' + end
  if (!body.includes(start) && !body.includes(end)) return body + '\n' + block + '\n'
  const from = body.indexOf(start)
  const to = body.indexOf(end)
  if (from < 0 || to < from || from !== body.lastIndexOf(start) || to !== body.lastIndexOf(end))
    throw new Error('ambiguous generated section')
  return body.slice(0, from) + block + body.slice(to + end.length)
}

export async function openRepository(directory, scope, { enabled = false, atomic = writeFileAtomic, lockOptions } = {}) {
  if (!enabled || !['user','workspace','environment'].every(k => typeof scope?.[k] === 'string' && scope[k]))
    throw new Error('recording scope is disabled or incomplete')
  const root = resolve(directory)
  if (await realpath(root) !== root) throw new Error('choose a canonical record directory')
  scope = { ...scope }

  async function checked(path) {
    const rel = relative(root, path)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || resolve(root, rel) !== path) throw new Error('outside record root')
    let current = root
    if (await realpath(root) !== root) throw new Error('record root redirected')
    for (const part of rel.split(sep)) {
      current = join(current, part)
      const entry = await stat(current)
      if (entry?.isSymbolicLink()) throw new Error('redirected record path')
    }
    return path
  }
  async function write(path, data) { await atomic(await checked(path), data, options) }
  const state = join(root, '.state')
  await mkdir(await checked(state), { recursive: true, mode: 0o700 })
  async function locked(fn) {
    const lock = await checked(join(state, 'writer'))
    await checked(lock + '.lock')
    return withFileLock(lock, fn, lockOptions)
  }
  function validateId(id) { if (!safeId.test(id)) throw new Error('invalid record id') }
  function marker(id) {
    validateId(id)
    return join(state, 'deleted', hash(JSON.stringify([scope.user,scope.workspace,scope.environment,id])))
  }
  async function scan(directory, found, diagnostics) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const path = await checked(join(directory, entry.name))
      if (entry.isDirectory()) { await scan(path, found, diagnostics); continue }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue
      const raw = await readFile(path, 'utf8')
      if (!/^\uFEFF?---\r?\n/.test(raw)) continue
      let doc
      try { doc = parseRecord(raw) }
      catch {
        diagnostics.push({ path, reason: 'invalid-markdown-record' })
        continue
      }
      if (doc.readOnly || !sameScope(doc.header.scope, scope)) continue
      if (found.has(doc.header.id)) throw new Error('duplicate record id')
      found.set(doc.header.id, { ...doc, path, version: hash(raw), raw })
    }
  }
  async function index(diagnostics = []) { const found = new Map(); await scan(root, found, diagnostics); return found }
  async function read(id) {
    if (await stat(await checked(marker(id)))) return null
    return (await index()).get(id) ?? null
  }
  return {
    read,
    async diagnostics() {
      const issues = []
      await index(issues)
      return issues
    },
    async ownedDrafts(id) {
      const directory = await checked(join(state, 'drafts'))
      if (!await stat(directory)) return []
      const drafts = []
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue
        const path = await checked(join(directory, entry.name))
        const raw = await readFile(path, 'utf8')
        let doc
        try { doc = parseRecord(raw) } catch { continue }
        if (!doc.readOnly && sameScope(scope, doc.header.scope) && (!id || doc.header.id === id)) drafts.push(path)
      }
      return drafts
    },
    async list() {
      const rows = []
      for (const row of (await index()).values())
        if (!await stat(await checked(marker(row.header.id)))) rows.push(row)
      return rows
    },
    async put(record, expectedVersion, { generated, fields = [], draftKey } = {}) {
      const raw = formatRecord(record)
      const { header } = record
      if (!sameScope(scope, header.scope)) throw new Error('scope mismatch')
      return locked(async () => {
        if (await stat(await checked(marker(header.id)))) return { status: 'deleted' }
        const current = await read(header.id)
        const path = await checked(current?.path ?? join(root, recordPath(header)))
        const disk = await stat(path) ? await readFile(path, 'utf8') : null
        async function conflict() {
          const draft = join(state, 'drafts', header.id + '-' + (draftKey ? hash(draftKey).slice(0, 32) : randomUUID()) + '.md')
          if (draftKey && await stat(await checked(draft))) return { status: 'conflict', draft }
          await write(draft, formatRecord({header:{...header,conflictBase:expectedVersion},body: generated === undefined ? record.body : mergeBody(record.body,generated)}))
          return { status:'conflict', draft }
        }
        if ((disk === null ? null : hash(disk)) !== expectedVersion || (disk !== null && !current)) return conflict()
        let next = raw
        if (current) {
          const merged = { ...current.header }
          for (const key of fields) {
            if (['scope','id','kind','identity','version'].includes(key) || !Object.hasOwn(header,key)) throw new Error('invalid field update')
            merged[key] = header[key]
          }
          next = formatRecord({header:merged,body:generated === undefined ? current.body : mergeBody(current.body,generated)})
        } else if (generated !== undefined) {
          next = formatRecord({header,body:mergeBody(record.body,generated)})
        }
        if (disk !== next) {
          if (disk !== null) await write(join(state,'history',header.id,hash(disk)+'.md'),disk)
          const latest = await stat(await checked(path)) ? await readFile(path,'utf8') : null
          if (latest !== disk) return conflict()
          await write(path,next)
        }
        return {status:'saved',version:hash(next),path}
      })
    },
    async remove(id) {
      return locked(async () => {
        const row = (await index()).get(id)
        await write(marker(id), 'deleted\n')
        if (row) await rm(await checked(row.path), {force:true})
      })
    },
  }
}
