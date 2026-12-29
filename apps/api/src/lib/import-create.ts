import type { ColumnSpec, Dialect } from '@tsmyadmin/shared'
import { capabilities, TypeInference } from '@tsmyadmin/shared'
import type { RowCell } from './import-rows.ts'

/** The start of a name that fits the server's limit (MySQL: 64 characters; PostgreSQL: 63 bytes), less room for a suffix. */
function clip(text: string, dialect: Dialect): string {
  const room = 8
  const { max, unit } = capabilities(dialect).identifier
  let out = ''
  let used = 0
  for (const ch of text) {
    used += unit === 'bytes' ? Buffer.byteLength(ch) : 1
    if (used > max - room) break
    out += ch
  }
  return out
}

/** A name safe to use as a column: not empty, trimmed, and not the same as an earlier one (`name`, `name_2`…). */
export function columnNames(header: readonly string[] | null, width: number, dialect: Dialect): string[] {
  const used = new Set<string>()
  return Array.from({ length: width }, (_, i) => {
    const base = clip((header?.[i] ?? '').trim(), dialect) || `col${i + 1}`
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}_${n}`
    used.add(name.toLowerCase())
    return name
  })
}

/** What the rows of a file say about the columns of a table made from it; the rows are read once and not kept. */
export class ColumnInference {
  private readonly types: TypeInference[] = []

  add(cells: readonly RowCell[]): void {
    for (const [i, cell] of cells.entries()) {
      this.types[i] ??= new TypeInference()
      this.types[i].add(cell)
    }
  }

  /** The cells of the widest row. */
  get width(): number {
    return this.types.length
  }

  /** Column specs for a createTable operation: every column nullable (a file says nothing about keys). */
  columns(names: readonly string[], dialect: Dialect): ColumnSpec[] {
    return names.map((name, i) => ({
      name,
      dataType: (this.types[i] ?? new TypeInference()).type(dialect).dataType,
      nullable: true,
      default: null,
      autoIncrement: false,
      comment: null,
      collation: null,
      onUpdate: null,
      check: null,
      generated: null,
    }))
  }
}
