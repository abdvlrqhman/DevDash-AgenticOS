// Read each quota with that grant's access token. The proxy owns token refresh and credential writes.
import { parseAntigravityQuotaSummary } from './t3-antigravity-limits.ts'
import { obj, poolRoster, privateFile, type LinkedAccount } from './account-pool-usage.ts'
import type { T3LimitWindow } from './t3-usage.ts'

type Limits = { windows: T3LimitWindow[]; message: string | null; checked: number | null }
const cache = new Map<string, Limits>()
const empty = (message: string): Limits => ({ windows: [], message, checked: Date.now() })
function percentWindow(id: string, label: string, used: unknown, reset: unknown, mins: number | null): T3LimitWindow[] {
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) return []
  const ms = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' ? Date.parse(reset) : NaN
  const resetsAt = Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : null
  return [{ id, label, usedPercent: used, remainingPercent: 100 - used, resetsAt,
    windowDurationMins: mins, kind: mins === 10080 ? 'weekly' : mins === 300 ? 'session' : 'other' }]
}

export async function accountLimits(account: LinkedAccount, fetchImpl: typeof fetch = fetch): Promise<Limits> {
  try {
    const cred = obj(JSON.parse(privateFile(account.file, 512 * 1024)))
    if (cred.type !== account.driver || cred.disabled === true) return empty('This account is disabled.')
    if (typeof cred.access_token !== 'string' || !cred.access_token) return empty('Sign in again to check limits.')
    const signal = AbortSignal.timeout(6500)
    async function request(url: string, extraHeaders: Record<string, string> = {}, body?: string) {
      const response = await fetchImpl(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal,
        headers: { Authorization: 'Bearer ' + cred.access_token, 'Content-Type': 'application/json', ...extraHeaders }, body })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(response.status === 401 ? 'expired' : 'unavailable')
      }
      return obj(await response.json())
    }
    let windows: T3LimitWindow[] = []
    if (account.driver === 'codex') {
      const headers: Record<string, string> = {}
      if (typeof cred.account_id === 'string' && cred.account_id) headers['ChatGPT-Account-Id'] = cred.account_id
      const quota = await request('https://chatgpt.com/backend-api/wham/usage', headers)
      function addWindows(prefix: string, group: string, value: unknown) {
        const limits = obj(value)
        for (const key of ['primary_window', 'secondary_window']) {
          const w = obj(limits[key])
          const mins = typeof w.limit_window_seconds === 'number' && w.limit_window_seconds > 0 ? w.limit_window_seconds / 60 : null
          const name = mins === 10080 ? 'Weekly' : mins === 300 ? '5-hour' : mins ? mins / 60 + '-hour' : key === 'primary_window' ? 'Primary' : 'Secondary'
          windows.push(...percentWindow(prefix + key, [group, name].filter(Boolean).join(' · '), w.used_percent, w.reset_at, mins))
        }
      }
      addWindows('', '', quota.rate_limit)
      if (Array.isArray(quota.additional_rate_limits)) {
        for (const [index, item] of quota.additional_rate_limits.entries()) {
          const extra = obj(item)
          addWindows(index + ':', typeof extra.limit_name === 'string' ? extra.limit_name : 'Additional', extra.rate_limit)
        }
      }
    } else if (account.driver === 'claude') {
      const quota = await request('https://api.anthropic.com/api/oauth/usage', { 'anthropic-beta': 'oauth-2025-04-20' })
      for (const [id, value] of Object.entries(quota)) {
        if (id !== 'five_hour' && !/^seven_day(?:_[a-z_]+)?$/.test(id)) continue
        const w = obj(value)
        const name = id === 'five_hour' ? '5-hour' : id.replace('seven_day', 'Weekly').replaceAll('_', ' ')
        windows.push(...percentWindow(id, name, w.utilization, w.resets_at, id === 'five_hour' ? 300 : 10080))
      }
    } else {
      const headers = { 'User-Agent': 'antigravity/1.5.17 linux/' + (process.arch === 'arm64' ? 'arm64' : 'amd64') }
      const summary = await request('https://aicode.googleapis.com/v1alpha/remote:getUserQuotaSummary', headers).catch(() => null)
      windows = parseAntigravityQuotaSummary(summary)
      if (!windows.length) {
        const body = JSON.stringify(typeof cred.project_id === 'string' ? { project: cred.project_id } : {})
        const data = await request('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels', headers, body)
        for (const [id, model] of Object.entries(obj(data.models))) {
          const info = obj(obj(model).quotaInfo)
          const fraction = info.remainingFraction ?? (typeof info.resetTime === 'string' ? 0 : null)
          if (typeof fraction === 'number') windows.push(...percentWindow(id, id, (1 - fraction) * 100, info.resetTime, null))
        }
      }
    }
    return { windows, checked: Date.now(), message: windows.length ? null : 'The provider did not report a limit for this account.' }
  } catch (e) { return empty(e instanceof Error && e.message === 'expired' ? 'Sign in again to check limits.' : 'Could not read this account’s limits.') }
}

let work: Promise<void> | null = null
export async function poolLimits(refresh = false) {
  const roster = poolRoster()
  const active = new Set(roster.map(a => a.id))
  for (const id of cache.keys()) if (!active.has(id)) cache.delete(id)
  if (!work) {
    const queue = roster.filter(a => refresh || Date.now() - (cache.get(a.id)?.checked ?? 0) > 60_000)
    const worker = async () => {
      for (let account = queue.shift(); account; account = queue.shift()) cache.set(account.id, await accountLimits(account))
    }
    work = Promise.all(Array.from({ length: Math.min(queue.length, 4) }, worker)).then(() => {}).finally(() => { work = null })
  }
  let timer: NodeJS.Timeout | undefined
  try { await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, 7500) })]) }
  finally { clearTimeout(timer) }
  return roster.map(({ id, driver, label }) => ({ id, driver, label,
    ...(cache.get(id) ?? { windows: [], message: 'Checking limits…', checked: null }) }))
}
