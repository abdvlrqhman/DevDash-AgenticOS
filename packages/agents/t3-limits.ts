export function matchAntigravityPoolGroup(modelSlug: string | null | undefined): string | null {
  if (!modelSlug) return null
  const bare = modelSlug.slice(modelSlug.lastIndexOf('/') + 1).trim().toLowerCase()
  if (bare.startsWith('gemini') || bare === 'antigravity-default') return 'Gemini models'
  if (bare.startsWith('claude') || bare.startsWith('gpt') || /^o[134](?:$|-)/.test(bare)) return 'Claude & GPT models'
  return null
}
