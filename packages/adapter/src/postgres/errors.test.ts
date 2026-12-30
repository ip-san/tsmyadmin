import { describe, expect, it } from 'vitest'
import { AdapterError } from '../types.ts'
import { mapPgError } from './errors.ts'

describe('mapPgError: a rejection that carries nothing', () => {
  it('is an ordinary failed query, not a TypeError', () => {
    for (const nothing of [null, undefined]) {
      const e = mapPgError(nothing)
      expect(e).toBeInstanceOf(AdapterError)
      expect(e).toMatchObject({ code: 'QUERY_FAILED', message: `UNKNOWN: ${nothing}` })
      expect(e.nativeCode).toBeUndefined()
    }
  })
})
