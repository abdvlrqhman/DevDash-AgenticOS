#!/usr/bin/env node
// A stand-in ACP agent for the harness tests (harness-acp.test.ts): it answers the way OpenCode does over ACP, with no
// model behind it, so the driver is tested without a provider or the network. A prompt asking to run `<cmd>` makes it
// ask permission for a shell call first. FAKE_ACP_LOG, when set, gets one JSON line per message it receives.
// Installed as `agy`, it answers as Antigravity does instead (antigravity.ts): its mode in ACP's session modes, starting
// in auto; its shell calls named only by kind, with a CommandLine. FAKE_ACP_MODES: the modes it offers. Started the way
// DevDash starts Codex's adapter (INITIAL_AGENT_MODE set), it answers as that does: its modes, its tool call shapes.
import { appendFileSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { createInterface } from 'node:readline'

const log = (x) => process.env.FAKE_ACP_LOG && appendFileSync(process.env.FAKE_ACP_LOG, `${JSON.stringify(x)}\n`)
// Only `opencode acp` (or the Codex adapter, with no subcommand) is an agent; others (`opencode models`) have nothing to say.
// `codex-acp cli …` as its terminal app, in tmux, says how it was started.
if (process.argv[2] === 'cli' && process.env.TMUX) log({ cli: process.argv.slice(2), adapterEnv: ['CODEX_CONFIG', 'INITIAL_AGENT_MODE'].filter((k) => k in process.env) })
if (process.argv[2] && process.argv[2] !== 'acp') process.exit(0)
const codex = !!process.env.INITIAL_AGENT_MODE
// Codex's adapter answers ACP's quota/status with its ChatGPT plan's windows, with or without a session.
const quota = basename(process.argv[1]) === 'codex-acp'

// FAKE_LOGIN_FILE: its sign-in, read once at its start, as the real agents do; "expired" fails every prompt; "elsewhere":
// another account, which has none of the earlier conversations, and whose new ones get other ids.
const login = process.env.FAKE_LOGIN_FILE ? readFileSync(process.env.FAKE_LOGIN_FILE, 'utf8').trim() : null
log({ config: process.env.OPENCODE_CONFIG_CONTENT ? JSON.parse(process.env.OPENCODE_CONFIG_CONTENT) : null, ...(codex ? { codexConfig: JSON.parse(process.env.CODEX_CONFIG), initialMode: process.env.INITIAL_AGENT_MODE } : {}) })
const send = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`)
let next = 1000
const waiting = new Map()
const ask = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); send({ id, method, params }) })
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } })
const model = { id: 'model', category: 'model', currentValue: 'fake/one', options: [{ value: 'fake/one' }, { value: 'fake/two' }] }
// Codex's adapter: grouped when the member has permission profiles; FAKE_STUCK_MODE: it won't leave Auto review.
const stuck = !!process.env.FAKE_STUCK_MODE
const mode = { id: 'mode', category: 'mode', currentValue: stuck ? 'agent' : process.env.INITIAL_AGENT_MODE, options: [
  { group: 'sandbox-modes', options: ['read-only', 'workspace-write', 'agent', 'agent-full-access'].map((value) => ({ value })) },
  { group: 'permission-profiles', options: [{ value: 'permission-profile:mine' }] },
] }
const collab = { id: 'collaboration_mode', category: 'collaboration_mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'plan' }] }
// Codex's adapter: each model's own reasoning levels (fake/two's go past max) and default level, and fast mode on a model
// with a fast tier. A new model keeps the level if it has it, else gets its own default; a level it lacks is refused.
// FAKE_EFFORT_STUCK: it says yes to a level and keeps its own.
const LEVELS = { 'fake/one': { levels: ['low', 'medium', 'high'], default: 'medium', fast: true }, 'fake/two': { levels: ['low', 'high', 'ultra', 'persistent'], default: 'high' } }
const effort = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium' }
const fast = { id: 'fast-mode', category: 'speed', currentValue: 'off', options: [{ value: 'off' }, { value: 'on' }] }
const codexOptions = () => [model, { ...effort, options: LEVELS[model.currentValue].levels.map((value) => ({ value })) }, ...(LEVELS[model.currentValue].fast ? [fast] : []), mode, collab]
const invalid = { error: { code: -32602, message: 'Invalid params' } }
function setCodex(p) {
  const now = LEVELS[model.currentValue]
  if (p.configId === 'model') {
    if (!LEVELS[p.value]) return invalid
    model.currentValue = p.value
    if (!LEVELS[p.value].levels.includes(effort.currentValue)) effort.currentValue = LEVELS[p.value].default
  } else if (p.configId === 'reasoning_effort') {
    if (!now.levels.includes(p.value)) return invalid
    if (!process.env.FAKE_EFFORT_STUCK) effort.currentValue = p.value
  } else if (p.configId === 'fast-mode') {
    if (!now.fast || !['on', 'off'].includes(p.value)) return invalid
    fast.currentValue = p.value
  } else return null
  log({ state: [model.currentValue, effort.currentValue, fast.currentValue] })
  return { configOptions: options() }
}
const options = () => (codex ? codexOptions() : [model])
const agy = basename(process.argv[1]) === 'agy'
const modes = { currentModeId: 'auto', availableModes: (process.env.FAKE_ACP_MODES ?? 'default,accept-edits,auto,plan').split(',').map((id) => ({ id, name: id })) }
const opened = (sessionId) => (agy ? { sessionId, modes, configOptions: [{ ...model, options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }] } : { sessionId, configOptions: options() })
// Like OpenCode, it says which commands the session has once it exists.
const commands = (sessionId) => setTimeout(() => update(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [
  { name: 'review', description: 'Review changes', input: { hint: '[commit|branch|pr]' } }, { name: 'compact', description: 'Compact the session' },
] }), 5)

// Codex's /goal, in the order codex-acp 2.14 sends it: the prompt's turn ends (its thread active, then idle), then its
// thread goes on by itself in a turn no prompt answers. "/goal hold": that turn waits until it is cancelled. "/goal
// fail": that turn starts compacting (its "Compact conversation" step) and fails, which codex-acp says only in its
// session info, as it does for any turn that isn't the prompt's.
let onCancel = () => {}
const threadStatus = (sessionId, type) => update(sessionId, { sessionUpdate: 'session_info_update', _meta: { codex: { threadStatus: type === 'active' ? { type, activeFlags: [] } : { type } } } })
const goal = (sessionId, hold, fail) => {
  const reply = (text) => {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `msg-${text}`, content: { type: 'text', text } })
    update(sessionId, { sessionUpdate: 'usage_update', used: 20, size: 1000 })
  }
  threadStatus(sessionId, 'active')
  reply('CHECKPOINT_A')
  threadStatus(sessionId, 'idle')
  setTimeout(() => {
    threadStatus(sessionId, 'active')
    setTimeout(() => {
      if (fail) {
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'compact_1', title: 'Compact conversation', kind: 'think', status: 'in_progress' })
        update(sessionId, { sessionUpdate: 'session_info_update', _meta: { codex: { error: { message: 'Your input exceeds the context window of this model.', turnId: 't2', willRetry: false } } } })
        return threadStatus(sessionId, 'idle')
      }
      reply(hold ? 'PARTIAL' : 'CHECKPOINT_B')
      if (hold) onCancel = () => threadStatus(sessionId, 'idle')
      else threadStatus(sessionId, 'idle')
    }, 50)
  }, 60)
  return { stopReason: 'end_turn' }
}

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { loadSession: true, ...(quota ? { quota: {} } : {}) } }),
  'quota/status': () => ({ pools: [
    { poolId: 'codex', state: 'available', meters: [{ meterId: 'primary', usedPercent: 25, window: 'PT5H', resetsAt: '2027-01-01T00:00:00.000Z' }] },
    { poolId: 'credits', label: 'Credits', state: 'exhausted', meters: [] },
  ] }),
  // FAKE_SIGNED_OUT: as Codex's adapter and agy answer when nobody is signed in.
  'session/new': () => {
    if (process.env.FAKE_SIGNED_OUT) return { error: { code: -32000, message: 'Authentication required' } }
    const id = login === 'elsewhere' ? 'ses_other' : 'ses_fake'
    commands(id)
    return opened(id)
  },
  // Antigravity's answer to a load says nothing of its modes here: DevDash has to set one anyway.
  'session/load': (p) => {
    if (process.env.FAKE_SIGNED_OUT) return { error: { code: -32000, message: 'Authentication required' } }
    if (login === 'elsewhere') return { error: { code: -32603, message: `no rollout found for thread id ${p.sessionId}` } }
    commands(p.sessionId)
    // FAKE_ACP_REPLAY: it replays the prompts it took (its log), as codex-acp does: one chunk per block, under one id.
    if (process.env.FAKE_ACP_REPLAY) {
      const took = readFileSync(process.env.FAKE_ACP_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
        .filter((m) => m.method === 'session/prompt' && m.params.sessionId === p.sessionId)
      took.forEach((m, i) => {
        for (const block of m.params.prompt) update(p.sessionId, { sessionUpdate: 'user_message_chunk', messageId: `user_${i}`, content: block })
        update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `reply_${i}`, content: { type: 'text', text: '4' } })
      })
    }
    const { sessionId: _, modes: __, ...r } = opened(p.sessionId)
    return r
  },
  'session/set_mode': (p) => { modes.currentModeId = p.modeId; return {} },
  'session/set_config_option': (p) => {
    const set = codex && setCodex(p)
    if (set) return set
    const o = options().find((x) => x.id === p.configId)
    if (o && !(o === mode && stuck)) o.currentValue = p.value
    return { configOptions: options() }
  },
  'session/delete': () => ({}),
  'session/set_title': (p) => ({ title: p.title }),
  'session/prompt': async (p) => {
    if (login === 'expired') return { error: { code: -32000, message: 'Authentication required' } }
    const text = p.prompt.map((b) => b.text ?? '').join(' ')
    if (codex && text.startsWith('/goal')) return goal(p.sessionId, text.includes('hold'), text.includes('fail'))
    // Codex compacts as a step of its own; OpenCode says so in its session info.
    if (codex && text.startsWith('/compact')) {
      update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call_compact', title: 'Compact conversation', kind: 'think', status: 'in_progress' })
      update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call_compact', status: 'completed' })
      return { stopReason: 'end_turn' }
    }
    if (text.startsWith('/compact')) {
      update(p.sessionId, { sessionUpdate: 'session_info_update', _meta: { 'opencode/compaction': { status: 'completed', messageId: 'msg_c', reason: 'manual' } } })
      return { stopReason: 'end_turn' }
    }
    // Only the message itself: what DevDash puts in front of it may quote earlier ones.
    if (p.prompt.at(-1)?.text === 'please break') return { error: { code: -32603, message: 'Internal error' } }
    // A context that fills, then falls the way a compaction makes it fall (Antigravity says nothing else).
    if (text === 'fill up' || text === 'fall') {
      update(p.sessionId, { sessionUpdate: 'usage_update', used: text === 'fall' ? 30_000 : 150_000, size: 200_000 })
      return { stopReason: 'end_turn' }
    }
    // Antigravity on a server whose location Google doesn't serve: its whole reply is its error line.
    if (agy && text === 'hello from afar') {
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'msg_far', content: { type: 'text', text: '\n⚠ FAILED_PRECONDITION (code 400): User location is not supported for the API use.\n' } })
      return { stopReason: 'end_turn' }
    }
    // Antigravity switching its own mode (as its planner can): the session's mode has to come back.
    if (agy && text.startsWith('switch to ')) update(p.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: (modes.currentModeId = text.slice(10)) })
    const cmd = /run `([^`]+)`/.exec(text)?.[1]
    const tool = /notify `([^`]+)`/.exec(text)?.[1]
    if (codex && (cmd || tool)) {
      // Codex's shapes: no tool name; a command's input is its line, an MCP call's says which server and tool.
      const call = `call_${next}`
      const rawInput = cmd ? { command: cmd, cwd: '/x' } : { server: 'devdash', tool: 'notify', arguments: { message: tool } }
      const meta = cmd ? {} : { _meta: { is_mcp_tool_call: true } }
      update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: call, kind: 'execute', title: cmd ?? 'devdash: notify', status: 'in_progress', rawInput, ...meta })
      // As the real adapter: its only refusal is "cancel", which ends the turn.
      const options = [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'accept_execpolicy_amendment', kind: 'allow_always' }, { optionId: 'cancel', kind: 'reject_once' }]
      const r = await ask('session/request_permission', { sessionId: p.sessionId, toolCall: { toolCallId: call, kind: 'execute', status: 'pending' }, options })
      const ok = r?.outcome?.optionId === 'allow_once'
      update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: call, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? 'ok' : 'declined' } }] })
      if (!ok) return { stopReason: 'cancelled' }
    } else if (cmd) {
      const call = `call_${next}`
      update(p.sessionId, { sessionUpdate: 'tool_call', toolCallId: call, ...(agy ? {} : { name: 'shell' }), kind: 'execute', status: 'pending', rawInput: agy ? { Cwd: '/x' } : { cwd: '/x' } })
      const toolCall = agy ? { toolCallId: call, kind: 'execute', title: 'Running command', status: 'pending', rawInput: { CommandLine: cmd, Cwd: '/x' } }
        : { toolCallId: call, name: 'shell', kind: 'execute', status: 'pending', rawInput: { command: cmd } }
      const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }]
      const r = await ask('session/request_permission', { sessionId: p.sessionId, toolCall, options })
      const ok = r?.outcome?.optionId === 'once'
      update(p.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: call, status: ok ? 'completed' : 'failed', content: [{ type: 'content', content: { type: 'text', text: ok ? `ran ${cmd}` : 'declined' } }] })
    }
    // An edit, as Antigravity asks for one: a diff, by kind.
    const file = /edit `([^`]+)`/.exec(text)?.[1]
    if (file) {
      const toolCall = { toolCallId: `call_${next++}`, kind: 'edit', title: `Edit ${file}`, status: 'pending', rawInput: { TargetFile: file, CodeContent: 'x' }, content: [{ type: 'diff', path: file, oldText: '', newText: 'x' }] }
      const r = await ask('session/request_permission', { sessionId: p.sessionId, toolCall, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] })
      log({ edit: r?.outcome })
    }
    update(p.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `msg_${next++}`, content: { type: 'text', text: cmd ? 'done' : '4' } })
    update(p.sessionId, { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.01, currency: 'USD' } })
    return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } }
  },
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const m = JSON.parse(line)
  if (!m.method) {
    waiting.get(m.id)?.(m.result)
    return void waiting.delete(m.id)
  }
  log({ method: m.method, params: m.params })
  if (m.method === 'session/cancel') onCancel()
  if (m.id === undefined) return // a notification (session/cancel)
  const h = handlers[m.method]
  const r = h && (await h(m.params ?? {}))
  send(!h ? { id: m.id, error: { code: -32601, message: `no ${m.method}` } } : r?.error ? { id: m.id, error: r.error } : { id: m.id, result: r })
}).on('close', () => process.exit(0))
