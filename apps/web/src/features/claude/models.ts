// Claude Code's model list, organised for people: the default (and what it really is), then one entry per family
// (Opus, Sonnet, ...) holding its versions, newest first. Built from whatever Claude Code reports, so new models and
// new families show up on their own.

export type ModelInfo = {
  value: string
  displayName: string
  description?: string
  /** The model ID a row stands for ('opus' → 'claude-opus-5-5'); 'default' resolves too. */
  resolvedModel?: string
  supportedEffortLevels?: string[]
  /** The heading it goes under when it isn't a Claude family: another agent's provider (OpenCode's "anthropic", "openrouter"). */
  group?: string
}
export type ModelRow = ModelInfo & { version: number[]; newest: boolean }
export type ModelFamily = { name: string; rows: ModelRow[] }

export const isDefaultModel = (v: string | null | undefined) => !v || v === 'default'

/** "claude-opus-4-8" → opus, [4, 8]; dates like 20251001 aren't versions. Falls back to the display name. */
function parse(m: ModelInfo) {
  if (m.group) return { family: m.group, version: [] as number[] }
  const id = m.resolvedModel ?? (m.value.startsWith('claude-') ? m.value : '')
  const parts = id.replace(/^claude-/, '').split('-')
  const family = parts[0] && /^[a-z]+$/.test(parts[0]) ? parts[0] : (m.displayName.split(/[\s(]/)[0] ?? m.value).toLowerCase()
  const version = parts.slice(1).filter((p) => /^\d{1,3}$/.test(p)).map(Number)
  if (!version.length) version.push(...(m.displayName.match(/\d+(?:\.\d+)*/)?.[0].split('.').map(Number) ?? []))
  return { family, version }
}

const newerFirst = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0)
    if (d) return d
  }
  return 0
}

export function groupModels(models: ModelInfo[]) {
  const def = models.find((m) => isDefaultModel(m.value))
  const families: ModelFamily[] = []
  for (const m of models) {
    if (m === def) continue
    const { family, version } = parse(m)
    const name = family.charAt(0).toUpperCase() + family.slice(1)
    let f = families.find((x) => x.name === name)
    if (!f) families.push((f = { name, rows: [] }))
    // An alias ('opus') always means the family's newest model; a full ID ('claude-opus-4-8') stays put.
    f.rows.push({ ...m, version, newest: !m.group && !m.value.startsWith('claude-') })
  }
  for (const f of families) f.rows.sort((a, b) => Number(b.newest) - Number(a.newest) || newerFirst(a.version, b.version))
  const defName = def
    ? models.find((m) => m !== def && def.resolvedModel && m.resolvedModel === def.resolvedModel)?.displayName
      // Claude Code's says "Opus 4.8 · …"; another agent's description is only a hint, not a model's name.
      ?? (def.description?.includes('·') ? def.description.split('·')[0]?.trim() : undefined)
    : undefined
  return { def, defName: defName || undefined, families }
}

/**
 * What a picker shows: "Claude Code's default · Opus 5.5" (whose default it is, given the agent), a model's name, or the
 * raw ID for one typed in by hand.
 */
export function modelLabel(models: ModelInfo[], value: string | null | undefined, agent?: string) {
  if (isDefaultModel(value)) {
    const { defName } = groupModels(models)
    const name = agent ? `${agent}'s default` : 'Default'
    return defName ? `${name} · ${defName}` : name
  }
  return models.find((m) => m.value === value)?.displayName ?? value!
}

/** The effort levels the chosen model supports; every level when Claude Code doesn't say. */
export function effortLevels(models: ModelInfo[], value: string | null | undefined, all: readonly string[]) {
  const m = isDefaultModel(value) ? groupModels(models).def : models.find((x) => x.value === value)
  return m?.supportedEffortLevels?.length ? all.filter((e) => m.supportedEffortLevels!.includes(e)) : [...all]
}

/**
 * The effort levels to offer for a model: Claude Code's (`all`, narrowed to its model's); another agent's as its
 * sessions reported them. null: none of the member's sessions has run it yet; []: it has no separate effort control.
 */
export function levelsFor(harness: string, models: ModelInfo[], value: string | null | undefined, all: readonly string[]): string[] | null {
  if (harness === 'claude') return effortLevels(models, value, all)
  const m = isDefaultModel(value) ? groupModels(models).def : models.find((x) => x.value === value)
  return m?.supportedEffortLevels ?? null
}
/** What a picker says when it has no levels to offer. */
export const effortNote = (levels: string[] | null, agent: string) =>
  levels === null ? `${agent} lists this model's levels once one of your sessions has run it.` : levels.length ? null : 'This model has no separate effort control: it runs on Auto.'
