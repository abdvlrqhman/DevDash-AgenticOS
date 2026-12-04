const RTL = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/gu
const LETTER = /\p{L}/gu
// Read left to right whatever the text around them: inline code, links, file paths.
const ALWAYS_LTR = /`[^`]*`|\w+:\/\/\S+|\S*[/\\]\S*/g

/**
 * "rtl" when most of the text's letters are in a right-to-left script (Arabic, Hebrew and their kin), else "ltr". Not
 * the first letter, as the browser's dir="auto" does: an Arabic sentence often opens with an English word, a name or a
 * path, and would then read left to right, its words out of order. Inline code, links and paths don't count; a tie
 * goes to the first letter. Pure, tested.
 */
export function textDir(s: string): 'rtl' | 'ltr' {
  const t = s.replace(ALWAYS_LTR, ' ')
  const rtl = t.match(RTL)?.length ?? 0
  const letters = t.match(LETTER)?.length ?? 0
  if (rtl * 2 !== letters) return rtl * 2 > letters ? 'rtl' : 'ltr'
  return /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u.test(t) ? 'rtl' : 'ltr'
}

/**
 * Each line's direction for text shown as typed: that of its paragraph (the lines up to a blank one), so a list typed
 * as "1- … / 2- …" keeps its numbers on one side instead of jumping as its lines lean Arabic or English. Blank lines:
 * undefined (they follow their container). Pure, tested.
 */
export function lineDirs(text: string): ('rtl' | 'ltr' | undefined)[] {
  const lines = text.split('\n')
  const out: ('rtl' | 'ltr' | undefined)[] = []
  for (let i = 0; i < lines.length;) {
    if (!lines[i]!.trim()) { out.push(undefined); i++; continue }
    let j = i
    while (j < lines.length && lines[j]!.trim()) j++
    const dir = textDir(lines.slice(i, j).join('\n'))
    for (; i < j; i++) out.push(dir)
  }
  return out
}
