// Called under account-pool.sh's per-member setup lock. The proxy hot-reloads this file.
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compareSync, hashSync } from 'bcryptjs'
import { parseDocument } from 'yaml'
import { assertRegularMemberUid } from './t3-local.ts'

export function enablePoolMeter(dir: string) {
  const uid = assertRegularMemberUid(process.getuid?.())
  function checkPrivate(path: string, directory = false) {
    const s = lstatSync(path)
    if (s.uid !== uid || (s.mode & 0o077) || !(directory ? s.isDirectory() : s.isFile())) throw new Error('Unsafe account pool file.')
  }
  checkPrivate(dir, true)
  const path = join(dir, 'proxy.yaml')
  checkPrivate(path)
  const raw = readFileSync(path, 'utf8')
  const doc = parseDocument(raw)
  if (doc.errors.length || doc.getIn(['server', 'host']) !== '127.0.0.1' || doc.getIn(['server', 'tls', 'enable']) !== true ||
      doc.getIn(['management', 'allow-remote']) === true || doc.getIn(['management', 'disable-control-panel']) !== true) {
    throw new Error('Account pool metering requires the private loopback configuration.')
  }
  const secretPath = join(dir, 'usage-key')
  const existing = doc.getIn(['management', 'secret-key'])
  if (!existsSync(secretPath)) {
    if (existing) throw new Error('Account pool management already has a key.')
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  }
  checkPrivate(secretPath)
  const secret = readFileSync(secretPath, 'utf8')
  if (!/^[a-f0-9]{64}$/.test(secret) || (existing && (typeof existing !== 'string' || !compareSync(secret, existing)))) {
    throw new Error('Account pool management key mismatch.')
  }
  const usage = ['observability', 'usage']
  if (existing && doc.getIn([...usage, 'usage-statistics-enabled']) === true && doc.getIn([...usage, 'redis-usage-queue-retention-seconds']) === 3600) return
  if (!existing) doc.setIn(['management', 'secret-key'], hashSync(secret, 10))
  doc.setIn([...usage, 'usage-statistics-enabled'], true)
  doc.setIn([...usage, 'redis-usage-queue-retention-seconds'], 3600)
  let result = doc.toString()
  try {
    JSON.parse(raw)
    result = JSON.stringify(doc.toJS())
  } catch { /* Preserve YAML comments in user-edited configurations. */ }
  const tmp = join(dir, '.usage-' + randomUUID())
  try {
    writeFileSync(tmp, result, { mode: 0o600, flag: 'wx' })
    if (readFileSync(path, 'utf8') !== raw) throw new Error('Account pool configuration changed during setup.')
    renameSync(tmp, path)
  } finally { if (existsSync(tmp)) unlinkSync(tmp) }
}

if (import.meta.main) {
  try { enablePoolMeter(process.argv[2]!) }
  catch { process.stderr.write('Could not enable private account pool metering.\n'); process.exitCode = 1 }
}
