<!-- translated-from: docs/architecture.md sha256:adf3a616d050be1b501cccfbc4c6526e5c06a7b9b099ec211fb867f95cb7b1ea -->

# Architecture

*日本語版: [docs/architecture.md](../architecture.md)*

For a developer meeting this codebase for the first time: **where everything is, and why it is that way.** Running it is covered by [deployment.md](deployment.md) and [operations.md](operations.md), using it by [user-guide.md](user-guide.md), and the conventions every change must keep by [CLAUDE.md](../../CLAUDE.md) and `.claude/rules/` (Japanese).

## Five files to read first

Before reading the whole document, follow one thread, "showing a table's rows", and you will see a type flow from `shared` → `adapter` → `api` → `web`. Read §2 (packages and the direction of dependencies) first and you will not get lost.

| # | File | What to look for |
|---|---|---|
| 1 | `packages/adapter/src/types.ts` | `DatabaseAdapter` is the contract MySQL and PostgreSQL keep in the same way. Find `browseRows`. The rule for adding a method is enforced by `ADAPTER_METHOD_NAMES` and the conformance tests |
| 2 | `packages/shared/src/schemas/browse.ts` | The shape of a browse request and response (Zod). The comments say why, for example why a table estimated above 100,000 rows is not `COUNT(*)`ed |
| 3 | `apps/api/src/routes/databases.ts` | `GET /databases/:db/tables/:table/rows`. Validate → call the adapter → JSON, all in one screenful: a model of a thin route |
| 4 | `apps/web/src/lib/queries/tables.ts` (`rowsQuery`) and `apps/web/src/routes/_app/db.$db/table.$table/index.tsx` | The call typed through `hc<AppType>`, and the route that shows it (the substance is in `features/browse`) |
| 5 | `packages/adapter/src/test/conformance/browse-and-insert.ts` (`describe('browseRows')`) | The same test runs on both MySQL and PostgreSQL: a specification you can run |

To see how a convention is enforced by machine, start with `scripts/check-sql-safety.mjs` (§8).

## 1. The whole picture

tsmyadmin is **one process**. Hono on Bun serves the API, and the same process serves the built SPA. The databases live outside it as connection targets, and the only data tsmyadmin itself keeps is the session store.

```mermaid
flowchart LR
  browser["Browser<br/>React 19 SPA"]
  subgraph proc["tsmyadmin process (Bun)"]
    static["Static files<br/>apps/web/dist"]
    api["Hono API<br/>/api/*"]
    store[("Session store<br/>SQLite (encrypted)")]
    pools["Connection pools<br/>one per session"]
  end
  mysql[("MySQL /<br/>MariaDB")]
  pg[("PostgreSQL")]

  browser -->|"HTML / JS"| static
  browser -->|"JSON, NDJSON<br/>cookie session"| api
  api --- store
  api --- pools
  pools -->|"mysql2"| mysql
  pools -->|"pg"| pg
```

**Why one process** — an administration tool is entrusted with credentials for each target. Keeping those out of the browser and confined to a server-side session has been the premise since phpMyAdmin, and that requires an API. Putting the SPA on a separate host would only add CORS and cookie configuration, so it is served from the same origin.

## 2. The packages and which way dependencies point

```mermaid
flowchart TD
  web["apps/web<br/>React SPA"]
  api["apps/api<br/>Hono routes, sessions"]
  adapter["packages/adapter<br/>DB abstraction, SQL generation"]
  shared["packages/shared<br/>Zod schemas, shared types"]
  drivers["mysql2 / pg"]

  web -->|"the hc&lt;AppType&gt; types only"| api
  web --> shared
  api --> adapter
  api --> shared
  adapter --> shared
  adapter --> drivers

  web -.->|"forbidden by a check"| adapter
  web -.->|"forbidden by a check"| drivers
  linkStyle 6,7 stroke:#c00,color:#c00,stroke-dasharray:4 4
```

The **forbidden directions** are checked mechanically by `scripts/check-architecture.mjs`: importing the adapter or a database driver from the web app, touching a driver directly from a route, or making `packages/shared` depend on another internal package all fail CI. That web → api carries types only is a convention, not a check. `packages/shared` depends on no other internal package.

| Layer | Responsibility | What it may touch |
|---|---|---|
| `packages/shared` | The Zod schemas that *are* the API contract, the shared types (`Cell`, `Namespace`, `DdlOp` …), reading and writing CSV | Nothing |
| `packages/adapter` | The `DatabaseAdapter` contract and its MySQL and PostgreSQL implementations, SQL generation, converting values for the wire | `mysql2` and `pg`, here and nowhere else |
| `apps/api` | HTTP, sessions, the audit log, assembling exports and imports | The database, through the adapter only |
| `apps/web` | The screens. Calls the API only through the `hc<AppType>` types | Sees nothing of the server but its types |

Terms: **`hc<AppType>`** is Hono's RPC client (`hc` from `hono/client`), where `AppType` is the type of the route definitions exported by `apps/api/src/app.ts`. It types the path, the path parameters and the request body (for response types, see the worked example under *Where to change what*). **`Namespace`** is `{ database, schema? }`, and only PostgreSQL has a `schema`.

## 3. The adapter layer

**Why there is no ORM** — the target's schema is known only at run time, because the user opens whatever database they like. An ORM that fixes the schema at compile time (Prisma and its kind) does not match that premise. What is actually needed is per-dialect SQL generation, catalog queries and wire conversion of values, and `packages/adapter` is exactly that, laid thinly over the drivers (`mysql2`, `pg`).

The point of this layer is to confine the dialect differences to one place. `base.ts` holds the dialect-independent logic (resolving a row key, browsing and updating rows, borrowing a connection); running a script in the SQL console and cancelling it is `ScriptRunner` in `sql-console.ts`, and the contract a dialect's driver keeps (`Conn` and the like) is in `driver.ts`. Dialect-specific SQL lives only in `mysql/` and `postgres/`.

```mermaid
classDiagram
  class DatabaseAdapter {
    <<interface>>
    +dialect
    +listDatabases() / listTables() / describeTable() / tableStats() / listPartitions() / countRows() / databaseGrants()
    +browseRows() / insertRow() / updateRow() / deleteRows() / readCell()
    +executeSql(ns, sql, opts) / cancelQuery(id)
    +iterateRows(ns, table) AsyncIterable~RowBatch~
    +showCreateTable() / listRoutines() / listTriggers()
    +listUsers() / showGrants() / canManageAccount()
    +serverInfo() / listProcesses() / killProcess() / lockWaits() / serverCatalog() / replicationInfo()
    +ddl : DdlBuilder
    +exporter : SqlExporter
    +users : UserSqlBuilder
  }
  class BaseAdapter {
    #borrow(ns) / withConn()
    +resolveRowKey(schema)
    +executeSql(ns, sql, opts)
  }
  note for BaseAdapter "Only the dialect-independent part: deciding the row key, browsing and updating rows, borrowing a connection. Running and cancelling console scripts is left to ScriptRunner (sql-console.ts), and the full-table scan (iterateRows) is implemented per dialect (MySQL: keyset paging, PostgreSQL: a cursor)"
  class MysqlAdapter
  class PostgresAdapter
  DatabaseAdapter <|.. BaseAdapter
  BaseAdapter <|-- MysqlAdapter
  BaseAdapter <|-- PostgresAdapter
```

- **The conformance suite is what guarantees the contract is the same.** `packages/adapter/src/test/conformance.ts` runs one suite against both MySQL and PostgreSQL (the suite is split into a file per group in `test/conformance/*.ts`, which `conformance.ts` calls in the original order; a later test uses what an earlier one left, so the order stays). `test/spec-consistency.test.ts` checks that every method listed in `ADAPTER_METHOD_NAMES` has a `describe('<method>')`, so listing a method makes it tested on both dialects automatically.
- **Building SQL**: identifiers go through `quoteIdent` / `quoteTable`, values through `Params` placeholders. The allowlist in `scripts/check-sql-safety.mjs` is the authority on which files may interpolate strings at all.
- **Lexing happens in one place**: `sql/split.ts` exports four things — `splitStatements` (`statementSteps`, one statement at a time, is the same scan), `stripComments`, `stripLeadingComments` and `setAssignments` (which pulls the assignments out of a MySQL `SET`, used to decide autocommit during an import) — and splitting statements, stripping leading comments and masking the audit log all go through them. Only the internal `scanToken` knows about literals, comments and the dialect differences (`#` is MySQL only; PostgreSQL nests block comments, has `E'…'` escapes and `$tag$`). Deciding whether a statement reads (`stripLiterals` in `base.ts`) and matching passwords for the audit log use separate regular expressions, for speed. See *Lexing and splitting statements* below.

### Lexing and splitting statements

`splitStatements` scans the input once and cuts it into statements. Too much of this is not "split SQL on `;`", so `test/split.test.ts` is the specification.

| Construct | How it is handled |
|---|---|
| String and identifier literals | Each dialect's escapes are interpreted (PostgreSQL `E'…'` and `$tag$…$tag$`, MySQL `\` escapes) |
| Comments | `--`, `/* */` (nested on PostgreSQL) and `#` (MySQL only). Leading comments can be stripped while keeping the line numbers |
| `DELIMITER` | Honoured only when it stands alone on a line (mysqldump compatible). The state is handed back to the caller as `state.delimiter` |
| Routine bodies | PostgreSQL's `BEGIN ATOMIC … END` counts the inner `CASE … END` and keeps the whole thing as one statement. Other bodies are held together by their delimiter (`DELIMITER` on MySQL, `$$` for plpgsql). A bare `BEGIN … END` is not counted |
| `COPY … FROM stdin` | The data block that follows is not read as SQL: everything up to `\.` is kept as one chunk (pg_dump's default form) |
| psql meta-commands | `\restrict` and `\unrestrict` are discarded; the rest are kept as statements and fail with `UNSUPPORTED` when run |
| `SET sql_mode` | MySQL's `NO_BACKSLASH_ESCAPES` is tracked and switches how later literals are read (including through a `@saved` variable, `REPLACE` and `CONCAT`) |
| A file that stops mid-way | `state.unterminated` reports that it ended inside a comment or a string |

**A large script never becomes an array** — scanning a 64 MB dump takes about a second, and the array of its statements weighs several times the dump. Imports and snapshots read one statement at a time with `statementSteps` and let other requests run in between (`apps/api/src/lib/pace.ts`).

### How values go over the wire

Rows travel as `Cell[][]` — arrays, because a JOIN result can repeat a column name. Not losing precision comes first.

```mermaid
flowchart LR
  db[("Value from the DB")] --> conv["driverValueToCell()"]
  conv --> nul["null / boolean<br/>as they are"]
  conv --> num["number<br/>safe integers and floats"]
  conv --> str["string<br/>BIGINT / DECIMAL / date-time / JSON"]
  conv --> bin["{ $bin } base64<br/>BLOB / bytea / BIT"]
  conv --> trunc["{ $text, length }<br/>text past the display limit"]
  conv --> cutbin["{ $bin, size }<br/>binary past the display limit"]
  nul & num & str & bin & trunc & cutbin --> ui["Screen / SQL result"]
  conv -. "UNCAPPED (no limit on text or binary)" .-> dump["Export"]
```

`{ $text }`, and `{ $bin, size }` with its `size` (the bytes of the whole value), are **for display only** and cannot be written back (the `InputCell` type does not accept it, and `toDbValue` refuses it). **Why it is made unwritable** — if a truncated value had an editable type, a user could UPDATE with a value whose tail had silently been cut off. The text limit applies only to the display path (browsing rows and running SQL), which is the only place that passes `DISPLAY`. Reading the catalog (view definitions, routine bodies, `SHOW CREATE`) is unlimited by default, and an export is `UNCAPPED` — no limit on text or binary.

Deciding the row key also lives in `base.ts` (`resolveRowKey`): primary key, then a NOT NULL unique index, then `ctid` on PostgreSQL or every column on MySQL. Views, sequences and the parent tables of partitioning or inheritance come out as `none` (not editable) — `ctid` is unique only within one physical relation and repeats across the children of a parent.

## 4. Sessions and connection pools

```mermaid
stateDiagram-v2
  [*] --> SignedOut
  SignedOut --> Authenticating: POST /api/session
  Authenticating --> SignedOut: bad credentials / host not allowed /<br/>plain HTTP / rate limited
  Authenticating --> Active: ping succeeded, cookie issued (signed ID only)
  Active --> Active: every request extends the TTL (sliding)
  Active --> Expired: TTL elapsed / DELETE /api/session /<br/>over the cap for this account, or signed in again
  Expired --> [*]: pool discarded
  note right of Active
    Credentials stay server-side.
    A pool holds at most 4 connections per session
    and closes one after 60 s idle (PostgreSQL
    has one pool per database connected to).
  end note
```

The cookie holds nothing but a signed session ID. Credentials live only in `apps/api/src/session/store.ts` (in memory) or `sqlite-store.ts` (encrypted with a key derived from `SESSION_SECRET`).

Each session has a pool of its own, so enough people would reach the database server's connection limit. A request therefore takes one of **the server's places** (`packages/adapter/src/server-slots.ts`, 40 by default) before it asks its pool. When they are all taken it waits its turn, and while more connections are open than there are places, one that is done is closed instead of kept idle. Cancelling a statement uses a connection of its own, so it gets through even then.

Memory is the other thing everybody shares: the API is one process, and running out ends it for all. A read meant for the screen cuts long values **as the driver parses each one** and lets the rest go (`cutOnArrival` in `sql/cells.ts`). Cutting the finished result instead would hold 200 MB per person for a page of 25 rows with 8 MB in each.

Besides sessions, a persistent store (SQLite / Redis) keeps two kinds of stored items in the same encrypted table: `savedQueries`, per account (saved queries, export templates, preferences, central columns, column transformations, the SQL history), and `sharedItems`, shared by every account of one database server — dialect, host and port — (user groups, change tracking, shared bookmarks). Both are owned by an HMAC, and each row's content is sealed and bound to the row. Each kind has its own cap (200 per account, 2,000 per server), beyond which the oldest go first. The memory store has neither: the former stay in the browser, and the screens for the latter are not shown.

## 5. The path of a request

### 5.1 Browsing rows (an ordinary GET)

```mermaid
sequenceDiagram
  participant B as Browser
  participant R as routes/databases.ts
  participant M as session/middleware.ts
  participant A as Adapter
  participant D as Database

  B->>R: GET /api/databases/:db/tables/:t/rows?…
  R->>M: requireSession (verify the cookie signature, extend the TTL)
  M-->>R: session (which holds the adapter)
  R->>R: validate with Zod (BrowseQuerySchema)
  R->>A: browseRows(ns, table, opts)
  A->>D: describeTable (columns, keys, constraints)
  A->>D: SELECT … (with the display limit)
  alt no filter and the estimate is over 100,000 rows
    A->>D: use the catalog estimate instead of issuing a COUNT
  else
    A->>D: COUNT(*) (stopped with LIMIT 100,001 → "at least 100,000")
  end
  A-->>R: ResultSet + total + the kind of count + key information
  R-->>B: JSON (matching BrowseResultSchema)
```

**Why the count stops at 100,000** — a filtered `COUNT(*)` with no usable index becomes a full scan, which would tie the database up every time a page is shown on a huge table. As phpMyAdmin does, counting stops at the cap and reports "at least 100,000" (with no filter, the catalog's estimate is enough). The kind of count travels to the screen as `CountKind` (`exact` / `estimate` / `lower_bound`).

### 5.2 Running SQL (streaming and cancellation)

```mermaid
sequenceDiagram
  participant B as Browser
  participant R as /sql/stream
  participant A as Adapter
  participant D as Database
  participant C as Cancelling connection

  B->>R: POST { sql, queryId }
  R-->>B: NDJSON headers (chunked)
  R->>A: executeSql(sql, { queryId, onResult })
  loop per statement (inside executeSql)
    A->>D: run one statement
    A-->>R: onResult(StatementResult, index)
    R-->>B: one line of {"type":"result","index":i,…}
  end
  R-->>B: {"type":"done", openTransaction} or {"type":"fatal"}
  Note over R,B: A blank line every 15 s (the heartbeat that keeps proxies happy).<br/>If the browser disconnects, R calls cancelQuery
  B->>R: POST /sql/cancel { queryId }
  R->>A: cancelQuery
  A->>C: KILL QUERY / pg_cancel_backend
  C->>D: signal
  A-->>R: whether it was interrupted (decided once the loop ends)
  R-->>B: {"cancelled": true}
```

### 5.3 DDL and account operations (a preview is mandatory)

```mermaid
sequenceDiagram
  participant U as User
  participant W as usePreviewFlow
  participant P as /ddl/preview or /users/preview
  participant E as /sql or /users/execute

  U->>W: submits the form
  W->>P: the op (validated by Zod)
  P-->>W: the generated SQL (passwords masked)
  W-->>U: shows the SQL in a dialog (dangerous operations ask for the name again)
  U->>W: confirms
  alt DDL
    W->>E: POST /sql (exactly the SQL that was previewed)
  else account operation
    W->>E: POST /users/execute (sends the op; the server regenerates the SQL)
  end
  E-->>W: a result per statement (account operations also report rolledBack)
```

**Never build a UI that runs without a preview** — that is an invariant (`.claude/rules/api-routes.md`).

How it runs then splits in two. DDL sends the SQL that was previewed straight to `/sql`, so that what the user read and what runs are the same text. An account operation sends no SQL back: `/users/execute` rebuilds it from the `op`, because the preview masked the password as `****` and there is no statement on hand that could be sent back as it is.

## 6. Export and import

Exporting **streams**. It reads the catalog one table at a time and sends 500 rows at a time. The requirement is that pouring the dump in from the top restores it, so the order of the sections is itself part of the specification (parent tables before children; tables, then foreign keys, then views — unwinding the dependencies as it goes).

```mermaid
flowchart TD
  s1["Header / preamble"] --> s2["Drops (PostgreSQL, reverse dependency order, one transaction)"]
  s2 --> s3["Sequence definitions"]
  s3 --> s4["Routines (string bodies, independent of tables)"]
  s4 --> s5["Tables (parent→child: CREATE + INSERT + advancing sequences)"]
  s5 --> s6["Foreign keys"]
  s6 --> s7["Sequence current values → OWNED BY"]
  s7 --> s8["Views and routines depending on row types (dependency order)"]
  s8 --> s9["REFRESH of materialized views"]
  s9 --> s10["Triggers and events"]
  s10 --> s11["Completion marker (N objects)"]
```

The dump is finished by later stages (`lib/export-package.ts`): the file name template → the character set (what was written is decoded again and compared, so a character the set cannot hold stops the export instead of turning into `?`) → gzip / ZIP (both stay streams; the ZIP writer is `lib/zip.ts`). A row range is an adapter with only `iterateRows` replaced (`withRowRange`), so every format takes it the same way. The body of each format lives in `export.ts` (SQL, CSV, JSON, XML, YAML), `export-documents.ts` (Markdown, LaTeX, Texy!, MediaWiki, HTML) and `export-office.ts` (ODS, ODT, DOCX).

A SQL import counts the statements, then reads the file again and runs them one by one. Wrapper statements go around the file, and the whole is treated as one script.

```mermaid
flowchart LR
  file["Upload"] --> dec["decodeUpload<br/>validate UTF-8"]
  dec --> split["statementSteps<br/>first pass: count, see how it ends"]
  split --> wrap["wrapScript<br/>disable FKs / BEGIN / terminator / COMMIT"]
  wrap --> exec["executeSql<br/>second pass: run while reading"]
  exec --> prog["onResult → progress NDJSON"]
  exec --> sum["RunSummary<br/>tally as results come"]
  sum --> warn["runWarnings<br/>CANCELLED / ROLLED_BACK…"]
```

An upload is opened first by `prepareImport` in `import-run.ts` (gzip and ZIP unpacked, the character set turned into UTF-8, the unpacked size capped). Unpacking runs on another thread (the asynchronous `zlib` calls), and the character set is converted 1 MB at a time, letting other requests in between (`decode.ts`; a piece ends right after a line break, because iconv-lite drops Big5 characters when one is cut in two). After that SQL goes to `importSql` and the rest (CSV, ODS, XML and MediaWiki tables) to `importRows`; a reader per format turns the file into a `RowsSource` (a heading plus rows), so creating the table (types inferred from the values), the duplicate-key choice and skipping rows are each in one place. The server-level import runs the same path in a namespace that has no database (`serverNamespace`).

**Why it reads twice** — the total for the progress bar, and refusing an empty file or one that ends inside a comment, are needed before anything runs. The second read costs about a second for 64 MB, but neither the statements nor the results are held (`ExecuteOptions.statements` takes them as they are read, and `keepResults: false` returns no results). Loading rows works the same way: each use reads the file again. During the first read (while the statements are counted) the adapter does not know of the run yet, so `cancelQuery` cannot stop it. A cancel in that time, or earlier while the file is unpacked and converted, goes to `EarlyStop` in `import-stop.ts`, and the import ends without handing over a single statement (`/sql/cancel` looks there first, then asks the adapter).

## 7. The web app

- Routing is TanStack Router (`apps/web/src/routes`; `routeTree.gen.ts` is generated). TanStack Query is the sole owner of server state. A form copies query values once as its initial state but **never re-synchronises them with `useEffect`** — when the subject changes, it is rebuilt with the state-from-props pattern.
- `features/*` never import each other; sharing goes through `components/` and `lib/`.
- UI strings live only in `config/locales/` and are read through `locale.*`. The strings first paint uses (the login page, the error page, the tabs, the error messages) are in `{ja,en}.ts`; those of the screens behind the login are in `screens-{ja,en}.ts`. The `/_app` route's `beforeLoad` loads the latter (`loadScreenStrings` in `config/locale-screens.ts`), and the router loads a screen's chunk only after `beforeLoad` has finished, so even a `const t = locale.x` at the top of a screen's module sees them. A module that reads a screen's strings imports `locale` from `@/config/locale-screens.ts` (the type of the `locale` in `locale.ts` has only the first-paint part, so a mix-up is a type error). `satisfies Locale` on `en.ts` and `satisfies ScreensLocale` on `screens-en.ts` make the type system guarantee they have the same shape as the Japanese ones.
- The language is decided in the order "the user's choice → the browser's language → Japanese", and switching reloads the page (each module reads `locale` once, when it is loaded).
- **Adding a language**: (1) create `config/locales/xx.ts` and `screens-xx.ts` and translate every string in the shape of `ja.ts` / `screens-ja.ts` (`satisfies Locale` / `satisfies ScreensLocale` make a missing one a type error); (2) add `xx: 'display name'` to `LOCALE_NAMES` in `config/locale.ts`, a line to its `LOADERS`, and a line to `LOADERS` in `config/locale-screens.ts` (forgetting one is a type error); (3) add it to `LOCALES` in `config/locale.test.ts`, which checks that every key and function arity matches `ja`; (4) run `bun run check`. The switcher lists it by itself. The server keeps no list of languages: when the account stores one, it only checks for two or three lower-case letters.

## 8. Quality gates

```mermaid
flowchart LR
  subgraph local["Local"]
    pc["pre-commit<br/>lint + tests for what changed + CLAUDE.md stat sync"] --> pp["pre-push<br/>check:static"]
  end
  subgraph ci["CI"]
    chk["check (types / lint / tests / static checks)"]
    int["integration<br/>MySQL 8.0+PG 14 / 8.4+PG 17"]
    ma["integration-mariadb<br/>10.11 / 11"]
    e2e["e2e<br/>Chromium / axe / WebKit as parallel jobs"]
    build["build (Docker / size)"]
    lh["lighthouse (warnings only)"]
    chk --> int & ma & e2e & build & lh
  end
  pp --> chk
```

When the machine is busy (tests of another worktree or session running at the same time), the pre-push tests start fewer workers (`localMaxWorkers` in `vitest.config.ts`, the arithmetic in `scripts/test-workers.mjs`). Vitest's default is "CPUs − 1" processes; several of those at once ran the machine out of memory into swap, and a worker missed Vitest's start timeout (60 seconds, not configurable) and failed with "Failed to start forks worker". There are two conditions, and when both apply the smaller count wins. One is other `vitest run` processes on the machine (counted with `ps`, from any worktree): "CPUs − 1" is then divided by the number of runs (at least 2 each). The 1-minute load lags by about a minute, so runs started at the same moment cannot see each other through the load alone. The other is a 1-minute load of at least half the CPUs: it then uses the CPUs that are left (at least 2). When neither applies, the default stays. CI keeps the default. `TEST_MAX_WORKERS=<n>` overrides it.

`check:static` also holds checks of the repository's own structure: the direction of dependencies (`check:arch`), how SQL is built (`check:sql-safety`), where doc comments sit (`check:doc-comments`), and **the length of a file (`check:file-size`)**. The last one fails a file past 800 lines (more than a reader holds in their head). The few files already past it are recorded with a reason in `scripts/file-size-baseline.json`: growing one fails, and when one shrinks its baseline comes down (`bun run check:file-size -- --update-baseline` only lowers; it never adds or raises, because that is a decision for a person: split the file, or add it by hand with the reason). Generated code and the string tables are exempt.

A check also counts **the places outside the adapter that ask which database it is** (`check:dialect-leaks`), and holds them where they are. The adapter exists so that no other layer has to know whether the server is MySQL or PostgreSQL; each `dialect === 'postgres'` in the API or the screens is a place that knows anyway, and a third database would have to be found in all of them. So the number per file is held in a baseline (`scripts/dialect-leaks-baseline.json`): **growing fails, and when it falls the baseline comes down** (`-- --update-baseline` only lowers). To lower it, express the difference as a capability (`packages/shared/src/capabilities.ts`) or move the work into the adapter's `ddl` or `export`. Tests, the adapter's per-dialect directories, the fake adapter and the language strings are not counted.

**Regular expressions that some input makes extremely slow** (`check:regex`) are refused as well. The API runs on one thread, so one pattern stuck on a long text stops the answers to everyone. In the API and `packages`, any pattern whose time grows faster than its input fails; on the screens' side, only one that grows exponentially does. To fix one, replace it with a single pass (such as `scanToken`), or write the repeated parts so that they exclude one another. Only when no long input can reach it, add it to `ACCEPTED` in `scripts/check-regex.mjs` with the reason.

The server side (`packages/shared`, `packages/adapter`, `apps/api`) also has a **floor** under how much the tests run (`check:coverage`). The unit tests and the real-database tests are measured together and compared with the per-file percentages in `scripts/coverage-baseline.json`. There are two: **statements** (the share that ran) and **branches** (the share of `if` sides and error paths taken: the weaker number, and the one a test of the happy path alone leaves behind). It fails when a file in the baseline drops by more than 10 points in either (a test stopped covering something, or code grew without one), or when a new file that is not in the baseline starts below 60% of its statements or 50% of its branches. It needs the databases, so it runs in the CI `integration` job rather than in `check:static` (`bun run check:coverage`). The baseline only goes up (`-- --update` adds new highs and new files and never lowers; lowering is done by hand, with a reason). The 10 points leave room for the two database versions in CI reaching slightly different branches; the aim is to notice a file going from tested to untested.

Coverage shows only that code ran, so **whether a test would notice a mistake** is checked with mutation testing (`bun run mutation`, Stryker). It breaks the code a little at a time (flips a condition, drops a statement, swaps an operator) and counts whether a test fails; a surviving mutant is a place the tests run through without checking it. It covers only the files listed in `stryker.config.mjs` and takes tens of minutes, so it is not in CI, and its score is read rather than gated (the first run left 4 in 10 mutants of the identifier length check alive, and following them found that the new name of a renamed or copied account was not held to the account limit; the DDL builders, `mysql/ddl.ts`, `postgres/ddl.ts` and `sql/ddl-common.ts`, went from 78.9% to 98%, and most of what is left changes no result; the account builders, `mysql/users.ts` and `postgres/users.ts`, and the SQL helpers for conditions, joins and cell conversion went from 64% to 99%; the dump text, `sql/export.ts`, `mysql/export.ts` and `postgres/export.ts`, and PostgreSQL's CREATE statements and readers went from 23% to 96%; the guards around the login, `totp.ts`, `allowlist.ts` and `rate-limit.ts`, the error mapping, and the import's type inference, `infer-type.ts`, which had no test of its own, went from about 60% to 97%; the adapter bodies, `mysql/adapter.ts` and `postgres/adapter.ts`, scored 67% once the integration tests were added, because the pool options, the connection setup, the full-table scan and the failure branches were not checked, and tests with the connection replaced by a fake brought them to 96% and 97%; the adapters' shared base, `base.ts`, went from 76% to 96% and the SQL console, `sql-console.ts`, from 75% to 87% (what is left are races in cancellation that a scripted connection cannot easily reach); the API's configuration and guards, `config.ts`, `docker-discovery.ts`, `snapshots.ts`, `routes/session.ts` and `routes/second-factor.ts`, the export and import builders, `export-*.ts` and `import*.ts`, and the web helpers such as `shortcuts.ts` and `account-prefs.ts` went from 30-90% to 90-100%, and on the way three bugs turned up: a removed favourite coming back when its send failed, an unclosed string password left half-visible in the audit log and on screen, and a database name appended twice to an `@DATABASE@` file name).

The test layers, from the bottom: unit (`sql/split`, the DDL snapshots, the pure functions of the web app) → **conformance** (real databases, one suite on both dialects) → API integration (real databases, per route) → E2E (Playwright: functional, a11y, visual).

## 9. Where to change what

| What you want to do | Where | What else it needs |
|---|---|---|
| Add a field to the API | `packages/shared/src/schemas/*` → `apps/api/src/routes/*` → web | Define the Zod schema first. The web app goes through `hc<AppType>` |
| Add a method to the adapter | `types.ts` → `base.ts` / `mysql/*` / `postgres/*` | First check whether an existing method already does it (for example `tableStats` already returns `indexBytes`). Add it to `ADAPTER_METHOD_NAMES` and to the conformance `describe`, and make it pass on both dialects. Implement it in `testing/fake-adapter.ts`, and classify it in `apps/api/src/lib/audit.ts` as either `AUDITED_METHODS` (anything that changes data, structure, an account or server state) or `PASSTHROUGH_METHODS` (`audit.test.ts` checks that every method is in one of them) |
| Add a filter operator (for example `not_starts_with`) | `packages/shared/src/schemas/browse.ts` (`FilterOpSchema`; also `NO_VALUE_OPS` / `LIST_OPS` if it takes no value or a list) → `packages/adapter/src/sql/conditions.ts` (`FILTER_SQL` is enforced by the type; `TEXT_OPS` if it matches on the text form; a branch in `conditionSql` if it is not a plain comparison) → the switch in `testing/fake-adapter.ts` → `search.ops` in both locales | No UI component changes (`SearchForm` and `QueryBuilderCriteria` iterate `FilterOpSchema.options`). Tests: the expected `TEXT_OPS` in `sql/conditions.test.ts` (fixed on purpose), and the conformance `browse-and-insert.ts` and `search-and-query.ts`. Docs: the "Search" row of `docs/user-guide.md` (and its English copy), and `CHANGELOG.md`. A difference between dialects shows up in `sql/conditions.ts`, not in `mysql/` or `postgres/` (the hooks are `ConditionHooks`) |
| Add a DDL operation | `packages/shared/src/schemas/ddl.ts` → `*/ddl.ts` → the web form | Snapshots for both dialects in `SAMPLE_OPS` in `test/ddl.test.ts`, and a UI that goes through the preview. When the SQL depends on the server's state (`copyTable`'s columns, the table list of `renameDatabase` / `copyDatabase`), the adapter's `prepareDdl` (`packages/adapter/src/{mysql,postgres}/prepare-ddl.ts`) fills it in before the SQL is built (the route only calls it) — **the table list of `renameDatabase` / `copyDatabase` overwrites whatever the request carried**. Do not build a destructive statement that depends on what was visible or listed at preview time: that is why a MySQL rename does not DROP the old database (it would take routines and events the account cannot see, and tables created after the preview) |
| Change a UI string | `config/locales/screens-ja.ts` and `screens-en.ts` (first paint's: `ja.ts` and `en.ts`) | Add the same key to both (`locale.test.ts` checks the shapes match). Writing it into a component is not allowed |
| Fix the documentation | `docs/*.md` (Japanese is the original) | Translate the matching file under `docs/en/` and re-stamp with `bun run docs:sync` (`bun run docs:i18n` checks they keep up) |
| Add an interface language | `LOCALE_NAMES` / `LOADERS` in `config/locale.ts`, `LOADERS` in `config/locale-screens.ts`, `locales/<code>.ts` and `locales/screens-<code>.ts`, and `LOCALES` in `locale.test.ts` | `ja.ts` is where the type comes from. Give a new table `satisfies Locale` (steps in §7) |
| Change a colour or the look | Tailwind classes | Always include the `dark:` variant |
| Add an environment variable | `apps/api/src/config.ts` | Update `.env.example` and the table in `docs/deployment.md` at the same time (and its translation; `bun run docs:i18n` checks it) |
| Support a new type | `docker/fixtures/*` → `*/values.ts` → conformance | `bun run db:reset`, and `typesRow1` on both dialects |
| Show something on the table diagram with highlights and steps | `components/schema-diagram/`: build an `OverlayStep` per step (`overlay.ts`) and pass them to `SchemaDiagram`'s `overlay`, `useStepPlayer` and `StepNarration` (examples: `features/browse/delete-impact.ts`, `features/sql/plan-steps.ts`) | Tell the same story in words through `StepNarration` (screen readers follow that). A diagram that does not move takes no `onMove` (it becomes `role="img"`). `diagramFor` draws only the tables concerned |
| Change how execution plans are read, or add a server's shape | `packages/adapter/src/{mysql,postgres}/explain.ts` (into the shared `PlanNode`) | Unit-test against plans captured from real servers in `packages/adapter/src/test/explain-plans/`. On the MySQL side there are three shapes: format 1, format 2 (MySQL 9) and MariaDB (see "MySQL 9 と EXPLAIN" in `.claude/rules/adapter.md`). Plans measured by running the statement (`analyzePlan`) are the `*-analyze.json` files (each step's `actual`) |

### Example: adding a field to the `GET /api/server/info` response

Working through it once is the quickest way to see where the types flow. To add `timezone` to `ServerInfo`:

1. Add `timezone: z.string().nullable()` to `ServerInfoSchema` in `packages/shared/src/schemas/server.ts` (the contract lives here and nowhere else)
2. Add the value to what `serverInfo()` returns in `packages/adapter/src/{mysql,postgres}/server.ts`. The return type comes from shared, so **doing only one of them fails the typecheck**
3. Add assertions for both dialects to `describe('serverInfo')` in `packages/adapter/src/test/conformance/server.ts`, and give the value to `testing/fake-adapter.ts` (the in-memory implementation the API tests use)
4. `apps/api/src/routes/server.ts` needs no change — the route returns what the adapter gave it and **does not validate the response at run time**. What holds the shape is `ServerInfoSchema.parse(...)` in `apps/api/src/app-server.test.ts`
5. `apps/web`: each file in `lib/queries/` names the shared type explicitly, as in `unwrap<ServerInfo>` (the `hc` types cover the path, the parameters and the body; the response is whatever type was passed to `unwrap<T>`). Add the display and the labels in `config/locales/screens-{ja,en}.ts` (the screen is behind the login; only strings shown on first load go in `{ja,en}.ts`)
6. `bun run check`, then `bun run db:up && bun run test:integration`

The step-by-step rules and checklists are in [CLAUDE.md](../../CLAUDE.md) (Compact Instructions) and `.claude/rules/`, in Japanese.
