import { basename } from 'node:path'
import { isPool, managePool, poolProvider } from './account-pool.ts'
import { linkedAccounts, privateFile } from './account-pool-usage.ts'
import { profileNames, profileDir } from './opencode.ts'

const path = '/v8/management/config/routing/strategy'
const allowed = ['fill-first', 'round-robin', 'weighted-round-robin']
function currentPool() { return profileNames().find(isPool) }

// A provider-qualified model ID survives the Antigravity CLI's built-in alias normalization.
// CLIProxyAPI also keeps the original unprefixed routes under its default prefix policy.
export async function prepareAntigravityRoutes(profile: string) {
  const accounts = linkedAccounts(profileDir(profile)).filter(a => a.driver === 'antigravity')
  if (!accounts.length) return
  await poolProvider(profile)
  for (const account of accounts) {
    if (JSON.parse(privateFile(account.file, 512 * 1024)).prefix) continue
    await managePool(profile, { method: 'PATCH', path: '/v8/management/credentials/fields',
      data: { name: basename(account.file), prefix: 'antigravity' } })
  }
}

export async function poolSettings() {
  const profile = currentPool()
  if (!profile) return { accounts: [], strategy: null }
  const accounts = linkedAccounts(profileDir(profile)).map(({ file, id, label, driver }) => {
    const metadata = JSON.parse(privateFile(file, 512 * 1024))
    const priority = Number(metadata.priority ?? 0)
    const weight = Number(metadata.weight ?? 1)
    return { id, label, driver, weight: Number.isSafeInteger(weight) ? weight : 1, priority: Number.isSafeInteger(priority) ? priority : 0 }
  }).sort((a, b) => b.priority - a.priority || a.label.localeCompare(b.label))
  const strategy = await managePool(profile, { method: 'GET', path })
  return { accounts, strategy: typeof strategy === 'string' ? strategy : null }
}
export async function changePoolSetting(r: { action?: unknown; id?: unknown; value?: unknown }) {
  const profile = currentPool()
  if (!profile) throw new Error('Add an account first.')
  if (r.action === 'strategy' && typeof r.value === 'string' && allowed.includes(r.value)) {
    await managePool(profile, { method: 'PUT', path, data: r.value })
  } else {
    const account = linkedAccounts(profileDir(profile)).find(a => a.id === r.id)
    if (!account) throw new Error('Account is no longer linked.')
    const name = basename(account.file)
    if (r.action === 'remove') await managePool(profile, { method: 'DELETE', path: '/v8/management/credentials', data: { name } })
    else if (r.action === 'priority' && typeof r.value === 'number' && Number.isSafeInteger(r.value) && Math.abs(r.value) <= 10000) {
      await managePool(profile, { method: 'PATCH', path: '/v8/management/credentials/fields', data: { name, priority: r.value } })
    } else if (r.action === 'weight' && typeof r.value === 'number' && Number.isSafeInteger(r.value) && r.value >= 0 && r.value <= 1000000) {
      await managePool(profile, { method: 'PATCH', path: '/v8/management/credentials/fields', data: { name, weight: r.value } })
    } else throw new Error('Invalid pool setting.')
  }
  return { updated: true }
}
