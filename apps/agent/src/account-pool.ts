// A pooled profile is opt-in. Only the generated provider overlay is passed to OpenCode.
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { Agent, request } from 'node:https'
import { connect } from 'node:tls'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertMemberConnection, assertMemberEndpoint, assertRegularMemberUid } from './t3-local.ts'

export const setupScript = fileURLToPath(new URL('../../../deploy/account-pool.sh', import.meta.url))
const run = promisify(execFile)
const directory = (profile: string) => join(homedir(), '.opencode-profiles', profile)
export function isPool(profile: string) {
  return /^account-pool(?:-[0-9]+)?$/.test(profile) && existsSync(join(directory(profile), '.devdash-pool-v1'))
}

// Upstream credential filenames can contain email addresses. Setup only needs a count.
export function poolAccounts(profile: string): string[] {
  try {
    const files = readdirSync(join(directory(profile), 'accounts'), { withFileTypes: true })
    const count = files.filter(file => file.isFile() && file.name.endsWith('.json')).length
    return count ? [`${count} saved account${count === 1 ? '' : 's'}`] : []
  } catch { return [] }
}

export const poolUsagePath = '/v8/management/observability/usage/queue?count=32'
const codexCatalogPath = '/v1/models?client_version='
export const antigravityDefinitionsPath = '/v8/management/routing/model-definitions/antigravity'
const poolStrategyPath = '/v8/management/config/routing/strategy'
type PoolOperation =
  | { method: 'GET'; path: '/v1/models' | typeof codexCatalogPath | typeof poolUsagePath | typeof poolStrategyPath | typeof antigravityDefinitionsPath }
  | { method: 'PUT'; path: typeof poolStrategyPath; data: string }
  | { method: 'PATCH'; path: '/v8/management/credentials/fields'; data: { name: string; priority: number } | { name: string; prefix: 'antigravity' } | { name: string; weight: number } }
  | { method: 'DELETE'; path: '/v8/management/credentials'; data: { name: string } }

async function poolRequest(port: number, ca: string, operation: PoolOperation, key?: string): Promise<{ status: number; body: string }> {
  const { path, method } = operation
  const allowed = (method === 'GET' && [poolStrategyPath, poolUsagePath, antigravityDefinitionsPath, codexCatalogPath, '/v1/models'].includes(path))
    || (method === 'PUT' && path === poolStrategyPath)
    || (method === 'PATCH' && path === '/v8/management/credentials/fields')
    || (method === 'DELETE' && path === '/v8/management/credentials')
  if (!allowed) throw new Error('Unsupported pool operation.')
  const body = 'data' in operation ? JSON.stringify(operation.data) : undefined
  await assertMemberEndpoint('http://127.0.0.1:' + port + '/mcp')
  const agent = new Agent({ keepAlive: false })
  const signal = AbortSignal.timeout(path.startsWith('/v1/models') ? 4500 : 5000)
  // The Agent can write credentials only after both certificate and connected peer ownership checks.
  agent.createConnection = (_options, callback) => {
    const socket = connect({ host: '127.0.0.1', port, ca, rejectUnauthorized: true })
    const abort = () => socket.destroy(new Error('Account pool connection timed out.'))
    const failed = (err: Error) => callback!(err, socket)
    socket.once('error', failed)
    socket.once('close', () => signal.removeEventListener('abort', abort))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    socket.once('secureConnect', () => {
      void assertMemberConnection(socket).then(() => {
        if (socket.destroyed) return
        socket.removeListener('error', failed)
        callback!(null, socket)
      }, () => socket.destroy(new Error('Unverified account pool peer.')))
    })
    return undefined
  }
  try {
    return await new Promise((resolve, reject) => {
      const req = request({ method, hostname: '127.0.0.1', port, path, agent, signal,
        headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}),
          ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}) } }, res => {
        const chunks: Buffer[] = []
        const limit = (path === codexCatalogPath ? 12 : path === '/v1/models' ? 1 : 8) * 1024 * 1024
        let bytes = 0
        res.on('error', reject).on('data', (chunk: Buffer) => {
          bytes += chunk.length
          if (bytes > limit) res.destroy(new Error('Oversized account pool response.'))
          else if (key && res.statusCode === 200) chunks.push(chunk)
        }).on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
      })
      req.on('error', reject)
      req.end(body)
    })
  } finally { agent.destroy() }
}

export function poolGet(port: number, ca: string, path: '/v1/models' | typeof codexCatalogPath | typeof poolUsagePath, key?: string) {
  if (path !== '/v1/models' && path !== codexCatalogPath && path !== poolUsagePath) throw new Error('Unsupported pool operation.')
  return poolRequest(port, ca, { method: 'GET', path }, key)
}

export async function managePool(profile: string, operation: Exclude<PoolOperation, { method: 'GET' }> | { method: 'GET'; path: typeof poolStrategyPath | typeof antigravityDefinitionsPath }) {
  if (!isPool(profile)) throw new Error('Account pool not configured.')
  const dir = directory(profile)
  const port = Number(readFileSync(join(dir, 'port'), 'utf8'))
  const ca = readFileSync(join(dir, 'tls.pem'), 'utf8')
  if ((await poolRequest(port, ca, { method: 'GET', path: poolStrategyPath })).status !== 401) throw new Error('Could not verify account pool authentication.')
  const result = await poolRequest(port, ca, operation, readFileSync(join(dir, 'usage-key'), 'utf8'))
  if (result.status !== 200) throw new Error('The account pool could not apply this request. Refresh Agent setup and retry.')
  return JSON.parse(result.body) as unknown
}

function catalog(dir: string, port: number, key?: string) {
  return poolGet(port, readFileSync(join(dir, 'tls.pem'), 'utf8'), '/v1/models', key)
}

export async function poolProvider(profile: string, family?: 'antigravity' | 'other') {
  assertRegularMemberUid(process.getuid?.())
  if (!isPool(profile)) throw new Error('Choose a configured account pool.')
  const dir = directory(profile)
  const port = Number(readFileSync(join(dir, 'port'), 'utf8'))
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid account pool port.')
  let anonymous
  try { anonymous = await catalog(dir, port) }
  catch {
    await run(setupScript, ['start', profile], { timeout: 10_000 }).catch(() => { throw new Error('Could not start your account pool.') })
    const deadline = Date.now() + 3500
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 150))
      try { anonymous = await catalog(dir, port); break } catch { /* listener is starting */ }
    }
  }
  if (anonymous?.status !== 401) throw new Error('Could not verify account pool authentication.')
  const result = await catalog(dir, port, readFileSync(join(dir, 'client-key'), 'utf8'))
  if (result.status !== 200) throw new Error('Account pool model discovery failed.')
  const body = JSON.parse(result.body) as { data?: { id?: unknown; owned_by?: unknown }[] }
  if (!Array.isArray(body.data)) throw new Error('Invalid account pool catalog.')
  const ids = [...new Set(body.data.filter(m => !family || (m?.owned_by === 'antigravity') === (family === 'antigravity')).map(m => m?.id).filter((id): id is string => typeof id === 'string' && /^[a-zA-Z0-9][\w./:-]{0,199}$/.test(id)))].sort()
  const codexIds = new Set(body.data.filter(m => m?.owned_by === 'openai').map(m => m.id))
  return { ids, codexIds, env: { NODE_EXTRA_CA_CERTS: join(dir, 'tls.pem') }, config: {
    enabled_providers: ['devdash-pool'],
    providers: { 'devdash-pool': { name: 'Account pool', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: `https://127.0.0.1:${port}/v1`, apiKey: `{file:${join(dir, 'client-key')}}` },
      models: Object.fromEntries(ids.map(id => [id, { name: id }])) } },
  } }
}

export async function prepareNativePool(profile: string) {
  if (!isPool(profile)) throw new Error('Choose a configured account pool.')
  await run(setupScript, ['start', profile], { timeout: 30_000 })
}

export async function pooledCodexCatalog(profile: string) {
  const pool = await poolProvider(profile, 'other')
  const dir = directory(profile)
  const key = readFileSync(join(dir, 'client-key'), 'utf8')
  const baseURL = pool.config.providers['devdash-pool'].settings.baseURL
  const { status, body } = await poolGet(Number(new URL(baseURL).port),
    readFileSync(join(dir, 'tls.pem'), 'utf8'), codexCatalogPath, key)
  if (status !== 200) throw new Error('The pool could not load its native Codex catalog.')
  const catalog = JSON.parse(body)
  if (!Array.isArray(catalog.models)) throw new Error('Invalid Codex pool catalog.')
  const models = catalog.models.filter((model: { slug?: string; visibility?: string }) =>
    model?.visibility === 'list' && pool.codexIds.has(model.slug))
  if (!models.length) throw new Error('The pool has no available Codex chat models.')
  return { models, baseURL, key, dir }
}
