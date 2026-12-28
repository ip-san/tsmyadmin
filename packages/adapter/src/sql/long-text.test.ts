import { describe, expect, it } from 'vitest'
import { pgExporter } from '../postgres/export.ts'
import { wrapReadOnly } from './read-wrap.ts'
import { copyBlock, splitStatements, stripLiterals, versionCommentBody } from './split.ts'

describe('stripLiterals', () => {
  it('leaves the words the server reads as code', () => {
    expect(stripLiterals('select \'delete\', "insert" -- update\n', 'postgres')).toBe('select  ,    \n')
    // `--` without a blank is minus twice on MySQL, a comment on PostgreSQL.
    expect(stripLiterals('select 2--delete', 'mysql')).toBe('select 2--delete')
    expect(stripLiterals('select 2--delete', 'postgres')).toBe('select 2 ')
    expect(stripLiterals('select /* a /* delete */ insert */ 1', 'postgres')).toBe('select   1')
  })

  it('keeps what never closes, so a word in it still refuses the statement as a plain read', () => {
    expect(stripLiterals("select 'a\\' for update", 'mysql')).toBe("select 'a\\' for update")
    expect(wrapReadOnly("select 'a\\' for update", 10, 'mysql')).toBeNull()
  })
})

describe('copyBlock', () => {
  it('parts the statement from its data', () => {
    expect(copyBlock('COPY t (a) FROM stdin ; \r\n1\n\n\\.')).toEqual({
      statement: 'COPY t (a) FROM stdin',
      data: '1\n\n',
    })
    expect(copyBlock('COPY t FROM\nSTDIN\n\\.')).toEqual({ statement: 'COPY t FROM\nSTDIN', data: '' })
    expect(copyBlock('COPY t FROM stdin;')).toBeNull()
    expect(copyBlock('COPY t FROM stdin;\n1\n')).toBeNull()
    expect(copyBlock("COPY t FROM '/x';\n\\.")).toBeNull()
  })
})

describe('versionCommentBody', () => {
  it('gives what the server runs, or null', () => {
    expect(versionCommentBody('/*!40000 ALTER TABLE t ENABLE KEYS */')).toBe('ALTER TABLE t ENABLE KEYS')
    expect(versionCommentBody('/*!*/')).toBe('')
    expect(versionCommentBody('/*!/')).toBeNull()
    expect(versionCommentBody('/* plain */')).toBeNull()
  })
})

describe('long runs of one character', () => {
  const quotes = '""'.repeat(200_000)
  it.each([
    ['semicolons in a string', () => wrapReadOnly(`select '${';'.repeat(400_000)}x'`, 10)],
    ['strings that never close', () => stripLiterals(`select ${"'\\".repeat(200_000)}`, 'mysql')],
    ['comments that never close', () => stripLiterals(`select ${'$/*'.repeat(130_000)}`, 'postgres')],
    ['blanks in COPY data', () => splitStatements(`COPY t FROM STDIN;\n${'\t'.repeat(400_000)}x\n\\.\n`, 'postgres')],
    ['blanks on a COPY line', () => copyBlock(`COPY t FROM STDIN${'\t'.repeat(400_000)}x\n\\.`)],
    ['blanks in a version comment', () => versionCommentBody(`/*!${' '.repeat(400_000)}x`)],
    // This one doubled its time with every pair of quotes.
    [
      'quotes in a routine name',
      () =>
        pgExporter.dropAll({ database: 'd', schema: 'public' }, [
          { kind: 'routine', name: 'f', statements: [`CREATE FUNCTION ${quotes} x`] },
        ]),
    ],
  ])('takes %s in its stride', (_name, run) => {
    const started = performance.now()
    run()
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
