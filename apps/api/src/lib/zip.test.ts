import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { compressStream, crc32, readZip, UnpackLimitError, type ZipEntry, zipStream } from './zip.ts'

const collect = async (parts: AsyncIterable<Uint8Array>) => Buffer.concat(await Array.fromAsync(parts))

async function* chunks(...parts: string[]) {
  for (const p of parts) yield p
}

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf4_3926)
  })

  it('continues from a running value', () => {
    const a = new TextEncoder().encode('1234')
    const b = new TextEncoder().encode('56789')
    expect(crc32(b, crc32(a))).toBe(0xcbf4_3926)
  })
})

describe('compressStream', () => {
  it('makes a gzip file that reads back whole', async () => {
    const text = 'hello, world\n'.repeat(1000)
    const zipped = await collect(
      compressStream('gzip', chunks('hello, world\n'.repeat(500), 'hello, world\n'.repeat(500)))
    )
    expect(zipped.length).toBeLessThan(text.length)
    expect(gunzipSync(zipped).toString('utf8')).toBe(text)
  })
})

describe('zipStream and readZip', () => {
  it('writes known and streamed entries, stored or deflated, and reads them back checked', async () => {
    const entries: ZipEntry[] = [
      { name: 'mimetype', data: 'application/x-test', store: true },
      { name: 'dir/日本語.txt', data: 'こんにちは' },
      { name: 'streamed.txt', data: chunks('abc\n'.repeat(2000), 'tail') },
      { name: 'bytes.bin', data: new Uint8Array([0, 1, 2, 255]) },
    ]
    const archive = await collect(zipStream(entries))
    const files = readZip(new Uint8Array(archive))
    expect(files.map((f) => f.name)).toEqual(['mimetype', 'dir/日本語.txt', 'streamed.txt', 'bytes.bin'])
    const text = (n: string) => new TextDecoder().decode(files.find((f) => f.name === n)?.bytes())
    expect(text('mimetype')).toBe('application/x-test')
    expect(text('dir/日本語.txt')).toBe('こんにちは')
    expect(text('streamed.txt')).toBe(`${'abc\n'.repeat(2000)}tail`)
    expect([...(files.find((f) => f.name === 'bytes.bin')?.bytes() ?? [])]).toEqual([0, 1, 2, 255])
    // The stored entry really is stored: its text is in the archive as it is, right after its header.
    expect(archive.toString('latin1')).toContain('mimetypeapplication/x-test')
  })

  it('reads an empty archive, and refuses a file that is not one or has a damaged entry', async () => {
    expect(readZip(new Uint8Array(await collect(zipStream([]))))).toEqual([])
    expect(() => readZip(new TextEncoder().encode('not a zip'))).toThrow(/Not a ZIP/)
    const archive = new Uint8Array(
      await collect(zipStream([{ name: 'a.txt', data: 'payload payload payload', store: true }]))
    )
    const at = Buffer.from(archive).indexOf('payload')
    archive[at] = 0x58
    expect(() => readZip(archive)[0]?.bytes()).toThrow(/damaged/)
  })
})

describe('limits', () => {
  it('refuses an entry that inflates past the size allowed, stored or deflated', async () => {
    const big = await collect(zipStream([{ name: 'a.txt', data: 'x'.repeat(100_000) }]))
    const [file] = readZip(new Uint8Array(big))
    expect(file?.bytes(200_000)).toHaveLength(100_000)
    expect(() => file?.bytes(1000)).toThrow(UnpackLimitError)
    const stored = await collect(zipStream([{ name: 'a.txt', data: 'x'.repeat(5000), store: true }]))
    expect(() => readZip(new Uint8Array(stored))[0]?.bytes(1000)).toThrow(UnpackLimitError)
  })

  it('reads an entry off the shared thread with the same checks: its bytes, the limit, damage, the method', async () => {
    const big = await collect(zipStream([{ name: 'a.txt', data: 'x'.repeat(100_000) }]))
    const [file] = readZip(new Uint8Array(big))
    expect(Buffer.from((await file?.read(200_000)) ?? []).toString()).toBe('x'.repeat(100_000))
    expect(await file?.read()).toEqual(file?.bytes())
    await expect(file?.read(1000)).rejects.toThrow(UnpackLimitError)
    await expect(file?.read(1000)).rejects.toThrow('The entry a.txt inflates to more than 1000 bytes')
    await expect(file?.read(99_999)).rejects.toThrow(UnpackLimitError)
    expect(await file?.read(100_000)).toHaveLength(100_000)

    const stored = new Uint8Array(await collect(zipStream([{ name: 's.txt', data: 'payload', store: true }])))
    expect(Buffer.from((await readZip(stored)[0]?.read(7)) ?? []).toString()).toBe('payload')
    await expect(readZip(stored)[0]?.read(6)).rejects.toThrow('The entry s.txt is larger than 6 bytes')
    stored[Buffer.from(stored).indexOf('payload')] = 0x58
    await expect(readZip(stored)[0]?.read()).rejects.toThrow('ZIP entry s.txt is damaged')

    // Deflated bytes that are not a deflate stream: damage, not a size past the limit.
    const broken = new Uint8Array(big)
    broken.fill(0xff, 40, 60)
    const failure = await readZip(broken)[0]
      ?.read(200_000)
      .then(
        () => null,
        (err: unknown) => err
      )
    expect(failure).toBeInstanceOf(Error)
    expect(failure).not.toBeInstanceOf(UnpackLimitError)
  })

  it('lets go of the input when the reader of a compressed stream stops early', async () => {
    let closed = false
    async function* endless() {
      try {
        for (;;) yield 'x'.repeat(100_000)
      } finally {
        closed = true
      }
    }
    const iterator = compressStream('gzip', endless())[Symbol.asyncIterator]()
    await iterator.next()
    await Promise.race([
      iterator.return?.(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hung')), 5000)),
    ])
    expect(closed).toBe(true)
  })
})
