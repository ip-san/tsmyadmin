import { COLUMN_HAS_SERIAL_SEQUENCE } from './pg-sequence.ts'

const DESCRIBE_TABLE = `SELECT c.relkind, obj_description(c.oid, 'pg_class'), c.reltuples,
          c.relkind <> 'p' AND EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhparent = c.oid),
          (SELECT string_agg(p.relname, $3 ORDER BY i.inhseqno) FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent
             WHERE i.inhrelid = c.oid AND p.relnamespace = c.relnamespace AND NOT c.relispartition)
   FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = $1 AND c.relname = $2`

const DESCRIBE_COLUMNS = `SELECT a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_get_expr(d.adbin, d.adrelid),
          a.attidentity, a.attgenerated, col_description(a.attrelid, a.attnum), co.collname,
          ${COLUMN_HAS_SERIAL_SEQUENCE}
   FROM pg_attribute a
   LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   LEFT JOIN pg_collation co ON co.oid = a.attcollation AND a.attcollation <> 0 AND co.collname <> 'default'
   WHERE a.attrelid = $4::regclass AND a.attnum > 0 AND NOT a.attisdropped
   ORDER BY a.attnum`

const DESCRIBE_INDEXES = `SELECT ic.relname, i.indisunique, i.indisprimary, am.amname,
          (SELECT string_agg(CASE WHEN k.attnum = 0 THEN pg_get_indexdef(i.indexrelid, k.ord::int, true) ELSE a.attname END, $3 ORDER BY k.ord)
           FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
           LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
           WHERE k.ord <= i.indnkeyatts),
          pg_get_expr(i.indpred, i.indrelid, true),
          pg_get_indexdef(i.indexrelid, 0, true), i.indisvalid, obj_description(i.indexrelid, 'pg_class'),
          -- Still being built (concurrently, by this session or another): not valid yet, and nothing failed. Another
          -- role's build is seen only with pg_read_all_stats (otherwise it is counted unusable, as before).
          EXISTS (SELECT 1 FROM pg_stat_progress_create_index p
                  WHERE p.index_relid = i.indexrelid
                    AND p.datid = (SELECT oid FROM pg_database WHERE datname = current_database()))
   FROM pg_index i
   JOIN pg_class ic ON ic.oid = i.indexrelid
   JOIN pg_am am ON am.oid = ic.relam
   WHERE i.indrelid = $4::regclass
     -- Not valid yet, and nothing failed: a partitioned table's index until each partition has its own, and an
     -- index a constraint holds (DROP INDEX cannot take it). Left out, as they always were.
     AND (i.indisvalid OR (ic.relkind = 'i'
          AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid)))
   ORDER BY i.indisprimary DESC, ic.relname`

const DESCRIBE_FOREIGN_KEYS = `SELECT con.conname, nr.nspname, cr.relname, con.confupdtype, con.confdeltype,
          (SELECT string_agg(a.attname, $3 ORDER BY x.ord) FROM unnest(con.conkey) WITH ORDINALITY AS x(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = x.attnum),
          (SELECT string_agg(a.attname, $3 ORDER BY x.ord) FROM unnest(con.confkey) WITH ORDINALITY AS x(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = x.attnum),
          NULL
   FROM pg_constraint con
   JOIN pg_class cr ON cr.oid = con.confrelid
   JOIN pg_namespace nr ON nr.oid = cr.relnamespace
   WHERE con.conrelid = $4::regclass AND con.contype = 'f'
     AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.oid = con.conparentid AND p.conrelid = con.conrelid)
   ORDER BY con.conname`

const DESCRIBE_REFERENCES = `SELECT con.conname, nf.nspname, cf.relname,
          (SELECT string_agg(a.attname, $3 ORDER BY x.ord) FROM unnest(con.conkey) WITH ORDINALITY AS x(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = x.attnum),
          (SELECT string_agg(a.attname, $3 ORDER BY x.ord) FROM unnest(con.confkey) WITH ORDINALITY AS x(attnum, ord)
             JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = x.attnum)
   FROM pg_constraint con
   JOIN pg_class cf ON cf.oid = con.conrelid
   JOIN pg_namespace nf ON nf.oid = cf.relnamespace
   WHERE con.confrelid = $4::regclass AND con.contype = 'f'
   ORDER BY nf.nspname, cf.relname, con.conname`

/**
 * What describes a table, as one statement: five one after another are five round trips, which is what opening a table
 * on a distant server is spent on. `$1` schema, `$2` table, `$3` SEP, `$4` the table as a regclass; each part is a
 * number of columns and the SELECT that gives them, and comes back as a JSON array of rows.
 * Put together from constants only: whatever is asked about goes in the parameters.
 */
export const PG_DESCRIBE_TABLE = `SELECT ${[
  [5, DESCRIBE_TABLE] as const,
  [9, DESCRIBE_COLUMNS] as const,
  [10, DESCRIBE_INDEXES] as const,
  [8, DESCRIBE_FOREIGN_KEYS] as const,
  [5, DESCRIBE_REFERENCES] as const,
]
  .map(([width, sql]) => {
    const names = Array.from({ length: width }, (_, i) => `c${i}`).join(', ')
    return `(SELECT coalesce(json_agg(json_build_array(${names})), '[]')::text FROM (${sql}) AS part (${names}))`
  })
  .join(', ')}`
