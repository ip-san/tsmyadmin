import { type FileTable, odsContent, odsTables, type SourceRow, wikiTables, xmlTables } from '../lib/import-rows.ts'

/** The tables a reader finds, with their rows read at once (the readers themselves hold none). */
const held =
  <Input, Options>(tables: (input: Input, options?: Options) => Generator<null, FileTable[]>) =>
  (input: Input, options?: Options) => {
    const steps = tables(input, options)
    let step = steps.next()
    while (!step.done) step = steps.next()
    return step.value.map(({ name, header, records }) => ({
      name,
      header,
      rows: [...records()].filter((r): r is SourceRow => r !== null),
    }))
  }

const heldOds = held(odsTables)
export const readOds = async (bytes: Uint8Array, options?: Parameters<typeof odsTables>[1]) =>
  heldOds(await odsContent(bytes), options)
export const readXmlTables = held(xmlTables)
export const readWikiTables = held(wikiTables)
