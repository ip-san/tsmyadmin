import { describe, expect, it } from 'vitest'
import { maskConnectionPassword } from './sql-secrets.ts'
import { stripTrailingSemicolons } from './sql-text.ts'

describe('stripTrailingSemicolons', () => {
  it('takes the semicolons and blanks around the end, and nothing inside', () => {
    expect(stripTrailingSemicolons('  select 1 ; ;\n')).toBe('select 1')
    expect(stripTrailingSemicolons('select 1; select 2;;')).toBe('select 1; select 2')
    expect(stripTrailingSemicolons(' ;; ')).toBe('')
  })
})

describe('masking a password in a URL', () => {
  it('hides up to the last @, whatever the scheme looks like', () => {
    expect(maskConnectionPassword("CONNECTION 'postgresql://u:p@ss/w@h:5432/d'")).toBe(
      "CONNECTION 'postgresql://u:****@h:5432/d'"
    )
    expect(maskConnectionPassword('1+mysql://u:secret@h')).toBe('1+mysql://u:****@h')
    expect(maskConnectionPassword('see http://host:8080/path')).toBe('see http://host:8080/path')
  })
})

describe('long runs of one character', () => {
  // Each took seconds (and four times as long for twice the text) as a pattern tried again from every character.
  it.each([
    ['semicolons before the end', () => stripTrailingSemicolons(`select '${';'.repeat(400_000)}x'`)],
    ['scheme-like text', () => maskConnectionPassword('A+'.repeat(200_000))],
    ['URLs without a password', () => maskConnectionPassword('a://b:c,'.repeat(50_000))],
  ])('takes %s in its stride', (_name, run) => {
    const started = performance.now()
    run()
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
