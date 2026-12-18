// claude-mem's own MCP server, held to its read-only recall tools, for sessions on agents other than Claude Code when
// the member's memory includes claude-mem: search → timeline → get_observations. Its write and other tools are left out
// of the list and refused if called. Usage: node claude-mem-recall.mjs <claude-mem>/scripts/mcp-server.cjs
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const ALLOWED = new Set(['search', 'timeline', 'get_observations'])
const NOTE = "claude-mem's memory of the owner's Claude Code sessions, read-only: search for an index with ids, timeline for context, then get_observations for the ids you need."
const server = spawn(process.execPath, [process.argv[2]], { stdio: ['pipe', 'pipe', 'inherit'] })
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`)
const lists = new Set()

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return void server.stdin.write(`${line}\n`) }
  if (m.method === 'tools/call' && !ALLOWED.has(m.params?.name)) return send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: `Not available here: ${m.params?.name}` } })
  if (m.method === 'tools/list') lists.add(m.id)
  server.stdin.write(`${line}\n`)
}).on('close', () => server.stdin.end())

createInterface({ input: server.stdout, crlfDelay: Infinity }).on('line', (line) => {
  let m
  try { m = JSON.parse(line) } catch { return void process.stdout.write(`${line}\n`) }
  if (lists.delete(m.id) && Array.isArray(m.result?.tools)) m.result.tools = m.result.tools.filter((t) => ALLOWED.has(t.name))
  if (m.result?.serverInfo && m.result.instructions) m.result.instructions = NOTE
  send(m)
})
server.on('exit', (code) => process.exit(code ?? 0))
