// DevDash tools for Claude Code (MCP over stdio: newline-delimited JSON-RPC 2.0). No dependencies, no tokens:
// calls go to this member's own agent socket, which relays them to the DevDash server, so they act as this member
// ("via Claude"). The project comes from the Claude session (DEVDASH_SESSION_ID) or the working folder.
import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { teamTools } from './team.mjs' // Team (optional)
import { assistantTools } from './assistant.mjs'
import { autopilotTools } from './autopilot.mjs'
import { delegationTools } from './delegation.mjs'

const SOCKET = process.env.DEVDASH_AGENT_SOCKET
const context = { sessionId: process.env.DEVDASH_SESSION_ID ?? null, cwd: process.cwd() }

const status = { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'review', 'done'] }
const priority = { type: 'string', enum: ['none', 'low', 'medium', 'high', 'urgent'] }
const project = { type: 'string', description: "Project short name (e.g. 'shop'). Omit to use this session's project." }
const number = { type: 'integer', description: 'Task number within the project (shop#12 → 12).' }
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

const TOOLS = [
  { name: 'project_info', description: "This session's DevDash project: name, repository, default branch, folder, open task count. Also lists every project.", inputSchema: obj({ project }) },
  { name: 'tasks_list', description: 'Tasks in a project (open ones, plus recently done). Filter by status or "mine" (assigned to the person you work for).', inputSchema: obj({ project, status, mine: { type: 'boolean' } }) },
  { name: 'task_get', description: 'One task with its details, comments and linked commits and sessions.', inputSchema: obj({ project, number }, ['number']) },
  { name: 'task_create', description: 'Create a task in the project, for nobody in particular, one team member, or everyone (one task each, so each does and closes their own).', inputSchema: obj({ project, title: { type: 'string' }, body: { type: 'string', description: 'Markdown.' }, status, priority, due: { type: 'string', description: 'YYYY-MM-DD' }, assignee: { type: 'string', description: 'Whose it is: a username or name, "me", or "everyone". Leave out for nobody.' } }, ['title']) },
  { name: 'task_update', description: 'Change a task: status, priority, due date, title, body, or assign it to yourself (assign_to_me). Move it to in_progress when you start and review when your work is ready.', inputSchema: obj({ project, number, status, priority, due: { type: ['string', 'null'] }, title: { type: 'string' }, body: { type: 'string' }, assign_to_me: { type: 'boolean' } }, ['number']) },
  { name: 'task_comment', description: 'Comment on a task (markdown), e.g. a summary of what you did.', inputSchema: obj({ project, number, body: { type: 'string' } }, ['number', 'body']) },
  { name: 'notes_list', description: 'Team notes (decisions, setup steps, links), optionally only one project\'s.', inputSchema: obj({ project, all_projects: { type: 'boolean', description: 'Every note, not only this project\'s.' } }) },
  { name: 'note_get', description: 'Read one note.', inputSchema: obj({ id: { type: 'integer' } }, ['id']) },
  { name: 'note_upsert', description: 'Create a note (no id) or update one (with id). Notes are visible to the whole team.', inputSchema: obj({ id: { type: 'integer' }, title: { type: 'string' }, body: { type: 'string', description: 'Markdown.' }, project, pinned: { type: 'boolean' } }) },
  {
    name: 'notify',
    description: "Send a push notification (their phone and DevDash) about this session. DevDash doesn't ping anyone when you finish a reply: you decide. It pulls people away from whatever they're doing, so err toward not sending. Send one when there's a real chance they've stepped away and something is worth coming back for (a long task done, a build, deploy or PR ready or broken, a decision only they can make), or when someone asked to be told. Not for quick answers, routine progress, or a question you're asking in the chat right now (DevDash already tells them you're waiting). DevDash adds whose agent and which session it's from.",
    inputSchema: obj({
      message: { type: 'string', description: 'One line, under 200 characters, no markdown, leading with what they would act on: "Checkout PR ready: 2 tests still flaky", not "Task done".' },
      to: {
        description: 'Who gets it. Default: whoever sent the message you are answering (the owner, or the teammate who asked). Otherwise team members by username or name, e.g. ["omar"], or "everyone" for the whole team (rarely: news for all of them).',
        anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }],
      },
      link: { type: 'string', description: 'A DevDash page to open instead of this session, like /tasks/shop/12.' },
    }, ['message']),
  },
  { name: 'sessions_mine', description: "The person's other DevDash sessions (ids, titles, agents, status, folders), to find one for session_message.", inputSchema: obj({}) },
  {
    name: 'session_message',
    description: "Send a message to another of the person's own sessions, on any agent: queued if it's working, starting it if it's idle. It sees who sent it (this session's title and id) and answers with this same tool, if at all. For coordinating sibling work (an API change the other side needs, a result it's waiting on), not chatter; to hand off a whole task use delegate_task.",
    inputSchema: obj({ id: { type: 'string', description: 'The session id (sessions_mine lists them).' }, text: { type: 'string', description: 'Self-contained: it has none of this conversation.' } }, ['id', 'text']),
  },
  {
    name: 'session_interrupt',
    description: "Stop the current turn of another of the person's own sessions (sessions_mine lists them), any agent: when it's going the wrong way or the person asks. Like its Stop button, it stays stopped until they write in it or resume it.",
    inputSchema: obj({ id: { type: 'string', description: 'The session id.' } }, ['id']),
  },
  { name: 'services_list', description: "The long-running services on this server you can see (yours, and those in projects shared with you that their owner didn't make private), with ports and state. Start new ones with `devdash service add` in Bash.", inputSchema: obj({}) },
  // Memory is Compacks (github.com/abdvlrqhman/compacks), answered by the member's agent (apps/agent/src/compacks.ts) for
  // this session's transcript and folder. Listed as the member chose (DEVDASH_MEMORY, below).
  { name: 'compacks_pack', description: "Compacks: your working state from this session's full transcript: the owner's rules (verbatim), goal, decisions, dead ends, delegated work, plan, files, open errors, exact ids. Call it after a compaction, or whenever you are unsure what was already decided or tried.", inputSchema: obj({ budget: { type: 'integer', description: 'Max tokens (default 4000)' } }) },
  { name: 'compacks_search', description: "Compacks: search this session's full transcript, including everything compaction removed (all words must match). all: true searches every earlier session of this project too, and its archive (turns, commits and session cards DevDash kept before Compacks: lines marked archive:). Returns event numbers ‹n› with snippets.", inputSchema: obj({ query: { type: 'string' }, limit: { type: 'integer' }, all: { type: 'boolean', description: 'Every earlier session of this project too' } }, ['query']) },
  { name: 'compacks_expand', description: 'Compacks: the exact original text of transcript event ‹n› (from a pack or a search), optionally with neighbours; or an archive entry in full by its id (search results marked archive:).', inputSchema: obj({ n: { type: 'integer' }, around: { type: 'integer', description: 'Events on each side (default 0)' }, id: { type: 'string', description: "An archive entry's id instead of n" } }) },
  { name: 'compacks_pin', description: "Compacks: pin what must survive every compaction: a rule the owner set, a decision and why, a dead end and why it failed, a fact. Scope 'project' (default) reaches every later session in this project and its worktrees; 'session' only this one.", inputSchema: obj({ kind: { type: 'string', enum: ['constraint', 'decision', 'dead_end', 'note', 'task', 'id'] }, text: { type: 'string' }, why: { type: 'string' }, scope: { type: 'string', enum: ['project', 'session'] }, replaces: { type: 'string', description: 'id or exact text of an earlier pin this one replaces' } }, ['kind', 'text']) },
  { name: 'compacks_handoff', description: "Compacks: a brief to paste into a task you delegate to another agent (delegate_task included): the owner's rules, pins, decisions, dead ends, and the files, errors and ids related to the task.", inputSchema: obj({ task: { type: 'string' }, budget: { type: 'integer' } }, ['task']) },
  { name: 'compacks_verify', description: 'Compacks: check a summary or handoff you wrote: which required facts (rules, goal, changed files, open errors, running delegations, plan) it is missing, and any file paths it invented.', inputSchema: obj({ text: { type: 'string' } }, ['text']) },
  { name: 'review_card_update', description: 'After you merge a dd/* branch into the default branch (or abandon it), close its "Ready to review" card so the founder doesn\'t see a card for work that already landed: status "merged" (pass merged_commit when you have it) or "dismissed" (give a short reason). Call this in the same step you merge a dd/* branch.', inputSchema: obj({ branch: { type: 'string', description: 'The dd/* branch of the card.' }, status: { type: 'string', enum: ['merged', 'dismissed'] }, reason: { type: 'string', description: 'For "dismissed": why, in a few words.' }, merged_commit: { type: 'string', description: 'The merge commit sha, if you have it.' } }, ['branch', 'status']) },
]

// The member's memory choice for this session (apps/agent/src/memory-mode.ts toolsOf): all Compacks tools, only the
// session's own state (what a compaction restore points to), or none. No tokens on a memory they turned off.
const MEMORY_TOOLS = { all: ['compacks_pack', 'compacks_search', 'compacks_expand', 'compacks_pin', 'compacks_handoff', 'compacks_verify'], state: ['compacks_pack', 'compacks_search', 'compacks_expand'], none: [] }
const ALL_MEMORY = new Set(MEMORY_TOOLS.all)
const memoryOn = new Set(MEMORY_TOOLS[process.env.DEVDASH_MEMORY] ?? MEMORY_TOOLS.all)
const listed = (tools) => tools.filter((t) => !ALL_MEMORY.has(t.name) || memoryOn.has(t.name))
// The memory before Compacks named its tools otherwise: a session that still knows them is answered as Compacks (the
// agent checks the member's choice for each, as for the tool it became). Not listed.
const OLD_MEMORY = new Set(['memory_pin', 'memory_search', 'memory_timeline', 'memory_get', 'session_state_get', 'transcript_search', 'transcript_expand'])

function call(method, params) {
  return new Promise((resolve, reject) => {
    if (!SOCKET) return reject(new Error('DevDash is not available in this session (no DEVDASH_AGENT_SOCKET).'))
    const sock = connect(SOCKET)
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('connect', () => sock.write(JSON.stringify({ op: 'rpc', method, params }) + '\n'))
    sock.on('data', (d) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      sock.end()
      const m = JSON.parse(buf.slice(0, i))
      if (m.error) reject(new Error(m.error))
      else resolve(m.result)
    })
    sock.on('error', () => reject(new Error('Could not reach DevDash on this server.')))
  })
}

// Updating DevDash itself: only in sessions of DevDash's own project (its GitHub repository), asked once at start.
const DEPLOY_TOOLS = [
  { name: 'devdash_deploy_status', description: "This DevDash server's own version: the live commit, commits on GitHub main not deployed yet, a deploy running or how the last one went (with its output if it failed), and requests waiting for an admin.", inputSchema: obj({}) },
  { name: 'devdash_deploy_request', description: "Ask the admins to deploy DevDash on this server: the newest commit on GitHub main, or `commit`. Push to main first; only commits on main can be deployed. An admin approves with one tap on the Server page, then the server builds, restarts and health-checks itself (rolling back if unhealthy). Ask only when the person wants it live. You can't deploy any other way: there is no sudo or root SSH.", inputSchema: obj({ commit: { type: 'string', description: 'A commit id on main. Omit for the newest.' }, note: { type: 'string', description: 'What it brings, in a line or two, for the admin who approves.' } }) },
]
const deployTools = () => call('mcp.devdash_here', { ...context, args: {} }).then((r) => (r?.here ? DEPLOY_TOOLS : []), () => [])

// Your own tailnet: devices on the Tailscale account you connected on the Network page, and
// their live online status. Scoped to you; listed in your own sessions, not team roles'.
const NET_TOOLS = [
  { name: 'net_devices', description: 'Devices on your own tailnet (the Tailscale account you connected on the Network page) with live online status, OS and tailnet IP. Check this before you try to reach one.', inputSchema: obj({}) },
  { name: 'net_check', description: 'Status of one device on your tailnet by name, host or tailnet IP: online or offline, its IP, and when it was last seen.', inputSchema: obj({ device: { type: 'string', description: 'Device name, hostname or tailnet IP.' } }, ['device']) },
]
const netTools = () => call('mcp.net_here', { ...context, args: {} }).then((r) => (r?.available ? NET_TOOLS : []), () => [])

let cached
const tools = () => (cached ??= Promise.all([teamTools(call, context), deployTools(), netTools(), assistantTools(call, context), autopilotTools(call, context), delegationTools(call, context)])
  .then(([team, deploy, net, assistant, autopilot, delegation]) => [...listed(TOOLS), ...deploy, ...net, ...team, ...assistant, ...autopilot, ...delegation]))

const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')

async function handle(m) {
  switch (m.method) {
    case 'initialize':
      return { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'devdash', version: '0.2.0' } }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: await tools() }
    case 'tools/call': {
      const name = m.params?.name
      if (!OLD_MEMORY.has(name) && !(await tools()).some((t) => t.name === name)) throw Object.assign(new Error(`Unknown tool ${name}`), { code: -32602 })
      try {
        const result = await call(`mcp.${name}`, { ...context, args: m.params?.arguments ?? {} })
        return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] }
      } catch (err) {
        return { content: [{ type: 'text', text: err.message }], isError: true }
      }
    }
    default:
      throw Object.assign(new Error(`Method not found: ${m.method}`), { code: -32601 })
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let pending = 0
let closed = false
const maybeExit = () => { if (closed && !pending) process.exit(0) }
rl.on('line', async (line) => {
  if (!line.trim()) return
  let m
  try {
    m = JSON.parse(line)
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  if (m.id === undefined || m.id === null) return // a notification (e.g. notifications/initialized): no reply
  pending++
  try {
    send({ jsonrpc: '2.0', id: m.id, result: await handle(m) })
  } catch (err) {
    send({ jsonrpc: '2.0', id: m.id, error: { code: err.code ?? -32603, message: err.message } })
  } finally {
    pending--
    maybeExit()
  }
})
// Claude closes stdin to stop the server: answer what's in flight first.
rl.on('close', () => { closed = true; maybeExit() })
