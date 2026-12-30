/** The quoted value that opens at `start`, and where what follows it starts; null when it never closes. */
function quotedValue(inner: string, start: number): { value: string; next: number } | null {
  let value = ''
  let i = start + 1
  for (;;) {
    const ch = inner[i]
    if (ch === undefined) return null
    if (ch === '\\' && i + 1 < inner.length) {
      value += inner[i + 1]
      i += 2
    } else if (ch === "'" && inner[i + 1] === "'") {
      value += "'"
      i += 2
    } else if (ch === "'") return { value, next: i + 1 }
    else {
      value += ch
      i++
    }
  }
}

/**
 * The values a MySQL `enum('a','b')` or `set('a','b')` column holds, from its type as the catalog prints it; null for
 * any other type. A quote inside a value is doubled (`'it''s'`) or backslash-escaped, as SHOW COLUMNS prints it.
 */
export function enumChoices(dataType: string): string[] | null {
  const m = /^(?:enum|set)\s*\(([\s\S]*)\)\s*$/i.exec(dataType.trim())
  if (!m) return null
  const inner = m[1] as string
  const out: string[] = []
  let i = 0
  while (i < inner.length) {
    if (inner[i] === ',' || inner[i] === ' ') {
      i++
      continue
    }
    const quoted = inner[i] === "'" ? quotedValue(inner, i) : null
    if (quoted === null) return null
    out.push(quoted.value)
    i = quoted.next
  }
  return out.length > 0 ? out : null
}
