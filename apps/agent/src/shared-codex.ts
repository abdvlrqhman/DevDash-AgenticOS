import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Rpc, notFound } from './acp.ts'
import { assertMemberOwnedRegularFile } from './t3-supervisor.ts'
import { assertRegularMemberUid } from './t3-local.ts'
import type { T3ReplyTokens } from './t3-thread-usage.ts'

export type SharedCodex = { bin: string; home: string }
type CodexUsage = T3ReplyTokens & { cachedInputTokens?: number; cacheWriteInputTokens?: number }

const CODEX = '/opt/devdash/codex/current/bin/codex'
const BWRAP = '/usr/bin/bwrap'
const PRIVATE_HOME = '/home/chat'

export function sharedCodexProvider(bin: string, home: string): SharedCodex | undefined {
  try {
    const managed = realpathSync(bin)
    if (managed !== realpathSync(CODEX)) return
    credentials(home)
    realpathSync(BWRAP)
    return { bin: managed, home }
  } catch {
    return
  }
}

function credentials(home: string) {
  const file = join(home, 'auth.json')
  assertMemberOwnedRegularFile(file, assertRegularMemberUid(process.getuid?.()))
  const auth = JSON.parse(readFileSync(file, 'utf8')) as {
    auth_mode?: string; OPENAI_API_KEY?: string
    tokens?: { access_token?: string; account_id?: string }
  }
  if (auth.auth_mode === 'apikey' && auth.OPENAI_API_KEY) return { type: 'apiKey', apiKey: auth.OPENAI_API_KEY } as const
  if (auth.auth_mode === 'chatgpt' && auth.tokens?.access_token && auth.tokens.account_id) {
    return { type: 'chatgptAuthTokens', accessToken: auth.tokens.access_token, chatgptAccountId: auth.tokens.account_id } as const
  }
  throw new Error('The shared Codex provider needs an active sign-in.')
}

const init = async (rpc: Rpc) => {
  await rpc.request('initialize', {
    clientInfo: { name: 'devdash', title: 'DevDash', version: '1' },
    capabilities: { experimentalApi: true },
  })
  rpc.notify('initialized', {})
}

// Refreshes are performed by Codex against its original login, in a process that never receives a chat prompt.
const refreshes = new Map<string, Promise<void>>()
function refresh({ bin, home }: SharedCodex) {
  const pending = refreshes.get(home)
  if (pending) return pending
  const update = (async () => {
    const child = spawn(bin, ['app-server'], {
      cwd: home, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, CODEX_HOME: home },
    })
    child.on('error', () => {})
    const rpc = new Rpc(child, { notify: () => {}, request: async (method) => { throw notFound(method) } })
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000)
    try {
      await Promise.race([
        (async () => { await init(rpc); await rpc.request('account/read', { refreshToken: true }) })(),
        new Promise<never>((_, reject) => child.once('error', reject)),
      ])
    } finally {
      clearTimeout(timer)
      child.kill('SIGKILL')
    }
  })().finally(() => refreshes.delete(home))
  refreshes.set(home, update)
  return update
}

export async function sharedCodexText(provider: SharedCodex, model: string, effort: string | null, prompt: string) {
  const login = credentials(provider.home)
  // No member files, sockets, environment or Codex configuration are mounted. The login is supplied over stdio.
  const child = spawn(BWRAP, [
    '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--die-with-parent', '--new-session',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
    '--ro-bind', '/etc/ssl/certs', '/etc/ssl/certs', '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
    '--ro-bind', '/etc/hosts', '/etc/hosts', '--ro-bind', dirname(dirname(provider.bin)), '/codex',
    '--dir', `${PRIVATE_HOME}/.codex`, '--chdir', PRIVATE_HOME, '--clearenv',
    '--setenv', 'HOME', PRIVATE_HOME, '--setenv', 'CODEX_HOME', `${PRIVATE_HOME}/.codex`, '--setenv', 'PATH', '/usr/bin:/bin',
    '/codex/bin/codex', 'app-server',
    '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'browser_use',
    '--disable', 'apps', '--disable', 'plugins', '--disable', 'multi_agent', '--disable', 'multi_agent_v2',
    '--disable', 'memories', '--disable', 'view_image', '-c', 'web_search="disabled"',
  ], { stdio: ['pipe', 'pipe', 'ignore'] })
  const completed = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => child.kill('SIGKILL'), 150_000)
  child.once('error', () => completed.resolve(false))
  child.once('close', () => completed.resolve(false))
  const answer = new Map<string, string>()
  let threadId: string | undefined
  let tokens: T3ReplyTokens | undefined
  const rpc = new Rpc(child, {
    async request(method) {
      if (method !== 'account/chatgptAuthTokens/refresh' || login.type !== 'chatgptAuthTokens') throw notFound(method)
      await refresh(provider)
      const current = credentials(provider.home)
      if (current.type !== 'chatgptAuthTokens' || current.chatgptAccountId !== login.chatgptAccountId) {
        throw new Error('The shared Codex account changed.')
      }
      const { accessToken, chatgptAccountId } = current
      return { accessToken, chatgptAccountId }
    },
    notify(method, params) {
      if (!threadId || params.threadId !== threadId) return
      if (method === 'thread/tokenUsage/updated') {
        const total = (params.tokenUsage as { total?: CodexUsage } | undefined)?.total
        if (total) {
          tokens = {
            totalTokens: total.totalTokens, inputTokens: total.inputTokens, outputTokens: total.outputTokens,
            cachedReadTokens: total.cachedInputTokens, cachedWriteTokens: total.cacheWriteInputTokens,
          }
        }
      }
      if (method === 'item/completed') {
        const item = params.item as { id: string; type: string; text?: string; phase?: string | null } | undefined
        if (item?.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string') answer.set(item.id, item.text)
      }
      if (method === 'turn/completed') {
        completed.resolve((params.turn as { status?: string } | undefined)?.status === 'completed')
      }
    },
  })
  try {
    // Race spawn and early process failures against startup as well as the turn.
    const run = async () => {
      await init(rpc)
      await rpc.request('account/login/start', login)
      const started = await rpc.request<{
        thread: { id: string; ephemeral: boolean; environments: unknown[] | null }
        model: string; modelProvider: string; approvalPolicy: string; instructionSources: string[]
      }>('thread/start', {
        cwd: PRIVATE_HOME, model, modelProvider: 'openai', allowProviderModelFallback: false,
        ephemeral: true, environments: [], approvalPolicy: 'never', sandbox: 'read-only',
        baseInstructions: 'You are a conversational assistant. Reply to the user in text. No tools or workspace are available.',
      })
      if (!started.thread?.ephemeral || started.thread.environments?.length !== 0 || started.model !== model
        || started.modelProvider !== 'openai' || started.approvalPolicy !== 'never' || started.instructionSources?.length !== 0) {
        throw new Error('Codex could not start a private chat with this model.')
      }
      threadId = started.thread.id
      await rpc.request('turn/start', {
        threadId, input: [{ type: 'text', text: prompt, text_elements: [] }], environments: [], ...(effort ? { effort } : {}),
      })
      return completed.promise
    }
    if (!(await Promise.race([run(), completed.promise])) || !answer.size) throw new Error('The shared Codex model did not return a reply.')
    return { text: [...answer.values()].join('\n\n').trim(), tokens }
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
  }
}
