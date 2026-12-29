import { describe, expect, it } from 'vitest'
import { CellSchema, InputCellSchema, isBinaryCell, isCutBinaryCell, isCutCell, isInputCell } from './cell.ts'

describe('a binary value cut for display', () => {
  const cut = { $bin: 'AQI=', size: 70_000 }
  const whole = { $bin: 'AQI=' }

  it('is a cell the server may return, with the size of the whole value', () => {
    expect(CellSchema.parse(cut)).toEqual(cut)
    expect(CellSchema.parse(whole)).toEqual(whole)
    expect(CellSchema.safeParse({ $bin: 'AQI=', size: -1 }).success).toBe(false)
    expect(CellSchema.safeParse({ $bin: 'AQI=', size: 1.5 }).success).toBe(false)
    expect(CellSchema.safeParse({ $bin: 'AQI=', length: 3 }).success).toBe(false)
  })

  it('is never a value to write: the whole one is', () => {
    expect(InputCellSchema.safeParse(cut).success).toBe(false)
    expect(InputCellSchema.safeParse(whole).success).toBe(true)
    expect(isInputCell(cut)).toBe(false)
    expect(isInputCell(whole)).toBe(true)
    expect(isInputCell({ $text: 'a', length: 9 })).toBe(false)
    expect(isInputCell(null)).toBe(true)
  })

  it('is told from a whole binary value and from cut text', () => {
    expect([isBinaryCell(cut), isCutBinaryCell(cut), isCutCell(cut)]).toEqual([true, true, true])
    expect([isBinaryCell(whole), isCutBinaryCell(whole), isCutCell(whole)]).toEqual([true, false, false])
    const text = { $text: 'a', length: 9 }
    expect([isBinaryCell(text), isCutBinaryCell(text), isCutCell(text)]).toEqual([false, false, true])
    for (const plain of [null, 'size', 0, true]) expect(isCutCell(plain)).toBe(false)
  })
})
