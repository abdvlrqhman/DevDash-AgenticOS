// Secrets out of text before it goes on a command line, which everyone on the server can read (ps): the earlier pins
// compacks.ts migrate hands to `compacks pin` (Compacks redacts what it keeps, with the same patterns). Patterns, no
// model: keys and tokens with a known shape, private key blocks, JWTs, passwords in URLs, and env-style assignments to
// secret-looking names.

const R = '[redacted]'
const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, `[redacted private key]`],
  [/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, R], // JWT
  [/\b(sk-ant-[\w-]{10,}|sk-(?:proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[\w-]{20,}|xox[abposr]-[\w-]{10,}|AIza[\w-]{35}|ya29\.[\w-]{20,}|npm_[A-Za-z0-9]{36}|tskey-[\w-]{20,}|hf_[A-Za-z0-9]{30,}|sk_(?:live|test)_[A-Za-z0-9]{20,}|rk_(?:live|test)_[A-Za-z0-9]{20,})/g, R],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, R], // AWS access key id
  // user:password@ in a URL (any scheme): the password goes.
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+):[^\s@/]+@/gi, (_m, pre) => `${pre}:${R}@`],
  // NAME=value / NAME: value / "name": "value" where the name says secret. A password's value always goes; a token's or
  // key's only when it looks random (a digit and 12+ characters, or 20+), so "max_tokens=200000" or "tokenizer: porter" stay.
  [/\b([A-Za-z0-9_.-]*?(secret|passw(?:or)?d|pwd|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|session[_-]?key)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)([^\s"',;)]{4,})/gi,
    (m, name, what, sep, value) => /secret|pass|pwd/i.test(what) || (value.length >= 12 && /\d/.test(value) && /[a-z]/i.test(value)) || value.length >= 20 ? `${name}${sep}${R}` : m],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, (_m, kind) => `${kind} ${R}`],
]

/** The text with every secret it recognises replaced. Pure, tested. */
export function redact(text: string): string {
  let t = text
  for (const [re, to] of RULES) t = t.replace(re, to as string)
  return t
}
