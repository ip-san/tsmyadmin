/**
 * A statement without the `;` and blanks around its end. A loop, not `/[\s;]+$/`: a pattern tries again from every
 * character of a run that turns out not to be at the end, and a megabyte of them would hold the server for hours.
 */
export function stripTrailingSemicolons(sql: string): string {
  const text = sql.trim()
  let end = text.length
  while (end > 0 && /[\s;]/.test(text.charAt(end - 1))) end--
  return text.slice(0, end)
}
