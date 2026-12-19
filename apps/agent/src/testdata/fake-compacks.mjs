#!/usr/bin/env node
// A stand-in for the compacks binary in tests (the real one: deploy/compacks-update.sh), with its two entry points'
// shapes, and the archive. `hook` SessionStart(compact) answers like Compacks 0.2.1 does, from the transcript it's given: every message in
// the user's turn as the user's, cited by its 0-based line (‹n›), except a teammate's (DevDash's note in any of its
// blocks, or its line's id, source_uuid or mergedSendUuids in COMPACKS_NOT_OWNER). `mcp` answers a tools/call with what it was asked, from where, with what
// environment. `archive` keeps entries by id in $COMPACKS_HOME/projects/<folder name>-<hash>/archive.jsonl, and says
// what it did as Compacks does. Logs to FAKE_COMPACKS_LOG.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

const [cmd, ...args] = process.argv.slice(2)
const input = cmd === '--version' || cmd === 'archive' ? '' : readFileSync(0, 'utf8')
const notOwner = process.env.COMPACKS_NOT_OWNER ?? null
const list = notOwner?.startsWith('@') ? readFileSync(notOwner.slice(1), 'utf8') : notOwner ?? ''
const theirs = new Set(list.split(/[\s,]+/).filter(Boolean))
const env = { transcript: process.env.COMPACKS_TRANSCRIPT ?? null, home: process.env.COMPACKS_HOME ?? null, noUpdate: process.env.COMPACKS_NO_UPDATE ?? null, llm: process.env.COMPACKS_LLM ?? null, notOwner: [...theirs], notOwnerDir: process.env.COMPACKS_NOT_OWNER_DIR ?? null, projectDirs: process.env.COMPACKS_PROJECT_DIRS ?? null }
if (process.env.FAKE_COMPACKS_LOG) appendFileSync(process.env.FAKE_COMPACKS_LOG, `${JSON.stringify({ cmd, args, input, cwd: process.cwd(), ...env })}\n`)

const asks = (file) => readFileSync(file, 'utf8').split('\n').flatMap((raw, n) => {
  let l
  try { l = JSON.parse(raw) } catch { return [] }
  const c = l.type === 'user' && !l.isCompactSummary ? l.message?.content : l.attachment?.type === 'queued_command' ? l.attachment.prompt : null
  const blocks = typeof c === 'string' ? [{ type: 'text', text: c }] : Array.isArray(c) ? c : []
  const ids = [l.uuid, l.attachment?.source_uuid, ...(l.mergedSendUuids ?? []), ...(l.attachment?.mergedSendUuids ?? [])]
  if (!blocks.length || blocks.some((b) => b.type === 'tool_result') || ids.some((u) => theirs.has(u))) return []
  const all = blocks.map((b) => b.text ?? '').join(' ')
  if (/^\s*<system-reminder>This message is from [^<]*a teammate/.test(all)) return []
  const text = all.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
  return text ? [`> ${text} ‹${n}›`] : []
})

if (cmd === '--version') console.log('compacks 0.2.1')
else if (cmd === 'hook') {
  const h = JSON.parse(input)
  const out = (text) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: h.hook_event_name, additionalContext: text } }))
  if (h.hook_event_name === 'SessionStart' && h.source === 'compact') {
    out(`<compact-pack harness="fake">\nYour context was compacted.\n\n## Latest from the user (verbatim)\n${asks(h.transcript_path).reverse().join('\n')}\n</compact-pack>\n`)
  } else if (h.hook_event_name === 'SessionStart' && h.source === 'startup' && process.env.FAKE_COMPACKS_PINS) {
    out(`<compact-pack harness="memory">\nMemory from earlier sessions in this project (Compacks).\n\n## Goal\n> someone's old goal ‹0›\n\n## Rules the user set (verbatim, always follow)\n- ${process.env.FAKE_COMPACKS_PINS}\n</compact-pack>\n`)
  } else if (h.hook_event_name === 'SubagentStart') out('<handoff>rules</handoff>')
} else if (cmd === 'mcp') {
  const m = JSON.parse(input.split('\n')[0])
  const text = JSON.stringify({ name: m.params.name, arguments: m.params.arguments, cwd: process.cwd(), ...env })
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } }))
} else if (cmd === 'pin') console.log(`pinned ${args.join(' ')}`)
else if (cmd === 'archive') {
  const dir = join(process.env.COMPACKS_HOME, 'projects', `${basename(process.cwd())}-${createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8)}`)
  const file = join(dir, 'archive.jsonl')
  const read = () => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
  const save = (items) => { mkdirSync(dir, { recursive: true }); writeFileSync(file, items.map((i) => `${JSON.stringify(i)}\n`).join('')) }
  const [sub, ...rest] = args
  if (sub === 'import') {
    const items = read()
    let added = 0, updated = 0, skipped = 0
    for (const l of readFileSync(rest[0], 'utf8').split('\n').filter(Boolean)) {
      const e = JSON.parse(l)
      if (!e.id || !e.text) { skipped++; continue }
      const i = items.findIndex((x) => x.id === e.id)
      if (i >= 0) { items[i] = e; updated++ } else { items.push(e); added++ }
    }
    save(items)
    console.log(`✓ archive: ${added} added, ${updated} updated, ${skipped} skipped\n  ${file}`)
  } else if (sub === 'remove') {
    const items = read()
    const kept = items.filter((i) => !rest.includes(i.id))
    save(kept)
    console.log(`✓ removed ${items.length - kept.length}`)
  } else if (sub === 'clear') { console.log(`✓ cleared ${read().length} entries`); save([]) }
  else { console.error('compacks: usage: compacks archive import <file.jsonl>'); process.exit(1) }
}
else { console.error(`unknown command ${cmd}`); process.exit(1) }
