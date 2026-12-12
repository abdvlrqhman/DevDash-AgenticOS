// Delegation's tools (apps/server/src/modules/delegation/service.ts), in a member's own sessions on every agent (not
// Hamasa's, not team roles'), while the member has delegation on and the session isn't delegated too deep already.
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const id = { type: 'string', description: 'The delegated session id (delegate_task returned it).' }

const TOOLS = [
  {
    name: 'agents_available',
    description: "Which coding agents you can hand a task to right now (installed, signed in, allowed by the person), their models, whether the person approves each delegation first, the person's routing hints, and the limits left.",
    inputSchema: obj({}),
  },
  {
    name: 'delegate_task',
    description: "Hand a self-contained task to another coding agent: it runs as a separate session of the person's, in this folder (worktree \"same\") or a fresh worktree of the project (\"new\"), with no more permissions than you have. It sees only the task you write, so brief it completely: the goal, where, constraints, how to check the result. Returns at once (or once the person allows it); DevDash posts its final reply into this session when it finishes, so carry on meanwhile. Use it when another agent suits the task better or it can run alongside your work, not for quick things.",
    inputSchema: obj({
      agent: { type: 'string', enum: ['claude', 'opencode', 'codex', 'antigravity'], description: 'claude = Claude Code.' },
      task: { type: 'string' },
      title: { type: 'string', description: 'A few words for its card and session list. Default: the first line of the task.' },
      model: { type: 'string', description: 'One of its models (agents_available lists them). Default: the person\'s.' },
      worktree: { type: 'string', enum: ['same', 'new'], description: 'Default "same": this folder. "new": its own worktree and branch (projects only).' },
    }, ['agent', 'task']),
  },
  { name: 'delegation_read', description: "One of the tasks this session delegated: its status, cost and latest reply in full (also a reply to the person's own message in it, which doesn't report here by itself).", inputSchema: obj({ id }, ['id']) },
  {
    name: 'delegation_message',
    description: "Send a follow-up to one of the sessions this session delegated (queued if it's working). Its reply comes back here like its first one.",
    inputSchema: obj({ id, text: { type: 'string' } }, ['id', 'text']),
  },
  { name: 'delegation_stop', description: 'Stop one of the sessions this session delegated. It keeps its conversation but no longer reports here.', inputSchema: obj({ id }, ['id']) },
]

export const delegationTools = (call, context) =>
  call('mcp.delegation_here', { ...context, args: {} }).then((here) => (here === true ? TOOLS : []), () => [])
