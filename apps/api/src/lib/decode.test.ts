import type { ExportCharset } from '@tsmyadmin/shared'
import iconv from 'iconv-lite'
import { describe, expect, it } from 'vitest'
import { caught } from '../test/caught.ts'
import { decodeSteps, decodeText, utf8Steps } from './decode.ts'
import type { ImportValidationError } from './import.ts'

/** Runs the steps to their end: what they return, and how often they could have paused. */
function finish<R>(steps: Generator<null, R>): { value: R; pauses: number } {
  let pauses = 0
  let step = steps.next()
  while (!step.done) {
    pauses++
    step = steps.next()
  }
  return { value: step.value, pauses }
}
const utf8 = (text: string) => new TextEncoder().encode(text)
const SAMPLE = 'id,name\n1,日本語のテキスト\n2,caf\u00e9 \u{1f600} 終わり\n'

describe('decodeText', () => {
  it('reads UTF-8 strictly and other character sets through their tables', async () => {
    expect(await decodeText(utf8('日本'), 'utf-8')).toBe('日本')
    expect(await decodeText(iconv.encode('日本語', 'cp932'), 'cp932')).toBe('日本語')
    expect(await decodeText(iconv.encode('日本語', 'euc-jp'), 'euc-jp')).toBe('日本語')
    await expect(decodeText(iconv.encode('日本語', 'cp932'), 'utf-8')).rejects.toThrow(/UTF-8/)
    // Bytes that mean nothing in the set are refused, not turned into replacement characters.
    await expect(decodeText(new Uint8Array([0x81]), 'cp932')).rejects.toThrow(/cp932/)
  })

  it('reads an empty file as empty text', async () => {
    expect(await decodeText(new Uint8Array(), 'utf-8')).toBe('')
    expect(await decodeText(new Uint8Array(), 'cp932')).toBe('')
  })
})

describe('decoding a piece at a time', () => {
  it('gives the same text wherever the pieces end, also inside a character', () => {
    const sets: ExportCharset[] = ['utf-8', 'cp932', 'euc-jp', 'gbk', 'big5', 'euc-kr', 'iso-8859-1', 'windows-1252']
    for (const charset of sets) {
      // What a set has no character for is written as `?`: the text to expect is what decoding in one go gives.
      const bytes = charset === 'utf-8' ? utf8(SAMPLE) : iconv.encode(SAMPLE, charset)
      const text = iconv.decode(bytes, charset)
      expect(text).not.toContain('\ufffd')
      for (const size of [1, 2, 3, 5, 7, bytes.length - 1, bytes.length, bytes.length + 1])
        expect(finish(decodeSteps(bytes, charset, size)).value, `${charset} by ${size}`).toBe(text)
    }
  })

  it('can pause after every piece', () => {
    expect(finish(decodeSteps(utf8('abcdefghij'), 'utf-8', 3)).pauses).toBe(4)
    // Another set is cut only after a line break: no character is in two pieces.
    expect(finish(decodeSteps(iconv.encode('abcdefghij', 'cp932'), 'cp932', 5)).pauses).toBe(1)
    expect(finish(decodeSteps(iconv.encode('ab\ncdefg\nhi\nj', 'cp932'), 'cp932', 2)).pauses).toBe(4)
    expect(finish(decodeSteps(new Uint8Array(), 'utf-8', 3)).pauses).toBe(0)
  })

  it('reads a view into a larger buffer, and only its own bytes', () => {
    const whole = Buffer.concat([Buffer.from('XX'), iconv.encode('日本語', 'cp932'), Buffer.from('YY')])
    const view = whole.subarray(2, whole.length - 2)
    expect(finish(decodeSteps(view, 'cp932', 4)).value).toBe('日本語')
    expect(finish(decodeSteps(Buffer.concat([Buffer.from('XX'), utf8('日本語')]).subarray(2), 'utf-8', 4)).value).toBe(
      '日本語'
    )
  })

  it('does not cut a character of Big5 in two (iconv-lite then loses one)', () => {
    // U+20D7F is two bytes in Big5-HKSCS and two units in the text.
    const bytes = new Uint8Array([0x73, 0x22, 0x8b, 0x44, 0x0a, 0x8b, 0x44, 0x8b, 0x44, 0x0a])
    const text = iconv.decode(Buffer.from(bytes), 'big5')
    expect(text).toBe('s"\u{20d7f}\n\u{20d7f}\u{20d7f}\n')
    for (const size of [1, 2, 3, 4, 5, 6, 7, 8]) expect(finish(decodeSteps(bytes, 'big5', size)).value).toBe(text)
  })

  it('leaves a byte order mark out', () => {
    expect(finish(decodeSteps(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]), 'utf-8', 2)).value).toBe('a')
  })

  it('names the line of the first byte that is not UTF-8, in whichever piece it is', async () => {
    const bad = new Uint8Array([...utf8('a\nb\n'), 0xff, ...utf8('\nc')])
    for (const size of [1, 2, 100]) {
      const e = await caught<ImportValidationError>(() => finish(decodeSteps(bad, 'utf-8', size)))
      expect(e.reason).toBe('INVALID_ENCODING')
      expect(e.params).toEqual({ line: 3 })
      expect(e.message).toBe('The file is not valid UTF-8 (near line 3)')
    }
    // Cut short inside a character: the end of the file is where it shows.
    const cut = utf8('ok\n日').subarray(0, 5)
    expect((await caught<ImportValidationError>(() => finish(decodeSteps(cut, 'utf-8', 2)))).params).toEqual({
      line: 2,
    })
  })

  it('names the line of the first byte another set cannot read', async () => {
    const bad = Buffer.concat([iconv.encode('一\n二\n', 'cp932'), Buffer.from([0x81]), Buffer.from('\n')])
    for (const size of [1, 3, 100]) {
      const e = await caught<ImportValidationError>(() => finish(decodeSteps(bad, 'cp932', size)))
      expect(e.reason).toBe('INVALID_ENCODING')
      expect(e.params).toEqual({ line: 3 })
      expect(e.message).toBe('The file is not valid cp932 (near line 3)')
    }
  })

  it('replaces what is not UTF-8 when it is not asked to refuse it', () => {
    expect(finish(utf8Steps(new Uint8Array([0x61, 0xff, 0x62]), false, 1)).value).toBe('a\ufffdb')
    expect(finish(utf8Steps(utf8('日本語'), false, 2)).value).toBe('日本語')
  })
})
