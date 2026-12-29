# アーキテクチャ

*English: [docs/en/architecture.md](en/architecture.md)*

このコードベースを初めて触る開発者向けに、**どこに何があり、なぜそうなっているか**を説明します。運用は [deployment.md](deployment.md) / [operations.md](operations.md)、利用者向けは [user-guide.md](user-guide.md)、変更時に必ず守る規約は [CLAUDE.md](../CLAUDE.md) と `.claude/rules/` にあります。

## 最初に読む 5 つ

全体を頭から読む前に、「テーブルの行を表示する」という 1 本の流れを追うと、型が `shared` → `adapter` → `api` → `web` と流れる様子がつかめます。先に §2（パッケージ構成と依存の向き）だけ読んでおくと迷いません。

| 順 | ファイル | 見どころ |
|---|---|---|
| 1 | `packages/adapter/src/types.ts` | `DatabaseAdapter` は MySQL と PostgreSQL が同じに守る契約。`browseRows` を探す。メソッドを足したときの決まりは `ADAPTER_METHOD_NAMES` と conformance テストが守る |
| 2 | `packages/shared/src/schemas/browse.ts` | 閲覧のリクエストとレスポンスの形（Zod）。「行数の見積もりが 10 万行を超える表は `COUNT(*)` しない」など、なぜそうするかがコメントにある |
| 3 | `apps/api/src/routes/databases.ts` | `GET /databases/:db/tables/:table/rows`。検証 → アダプターの呼び出し → JSON が 1 画面に収まる、薄いルートの見本 |
| 4 | `apps/web/src/lib/queries/tables.ts`（`rowsQuery`）と `apps/web/src/routes/_app/db.$db/table.$table/index.tsx` | `hc<AppType>` で型が付いた呼び出しと、それを表示するルート（実体は `features/browse`） |
| 5 | `packages/adapter/src/test/conformance/browse-and-insert.ts`（`describe('browseRows')`） | 同じテストが MySQL と PostgreSQL の両方で走る。実行できる仕様書 |

規約を機械で守らせる仕組みの作りを見るなら、`scripts/check-sql-safety.mjs` から（§8）。

## 1. 全体像

tsmyadmin は **1 プロセス**です。Bun 上の Hono が API を提供し、同じプロセスがビルド済み SPA を配信します。データベースは接続先として外部にあり、tsmyadmin 自身が持つ永続データはセッションストアだけです。

```mermaid
flowchart LR
  browser["ブラウザ<br/>React 19 SPA"]
  subgraph proc["tsmyadmin プロセス（Bun）"]
    static["静的配信<br/>apps/web/dist"]
    api["Hono API<br/>/api/*"]
    store[("セッションストア<br/>SQLite（暗号化）")]
    pools["接続プール<br/>セッションごと"]
  end
  mysql[("MySQL /<br/>MariaDB")]
  pg[("PostgreSQL")]

  browser -->|"HTML / JS"| static
  browser -->|"JSON・NDJSON<br/>Cookie セッション"| api
  api --- store
  api --- pools
  pools -->|"mysql2"| mysql
  pools -->|"pg"| pg
```

**なぜ 1 プロセスか** — 管理ツールは接続先ごとに資格情報を預かります。ブラウザに資格情報を持たせず、サーバー側セッションに閉じ込めるのが phpMyAdmin 以来の前提で、そのためには API が必要です。SPA を別ホストに置くと CORS と Cookie の設定が増えるだけなので、同一オリジンで配信します。

## 2. パッケージ構成と依存の向き

```mermaid
flowchart TD
  web["apps/web<br/>React SPA"]
  api["apps/api<br/>Hono ルート・セッション"]
  adapter["packages/adapter<br/>DB 抽象・SQL 生成"]
  shared["packages/shared<br/>Zod スキーマ・共有型"]
  drivers["mysql2 / pg"]

  web -->|"hc&lt;AppType&gt; の型のみ"| api
  web --> shared
  api --> adapter
  api --> shared
  adapter --> shared
  adapter --> drivers

  web -.->|"検査で禁止"| adapter
  web -.->|"検査で禁止"| drivers
  linkStyle 6,7 stroke:#c00,color:#c00,stroke-dasharray:4 4
```

このうち**禁止方向**は `scripts/check-architecture.mjs` が機械的に検査します（web からアダプターや DB ドライバーを import する、ルートがドライバーを直接触る、`packages/shared` が内部パッケージに依存する、と CI が落ちます）。web → api が型だけであることは規約で、検査はしていません。`packages/shared` は他の内部パッケージに依存しません。

| 層 | 責務 | 触ってよい範囲 |
|---|---|---|
| `packages/shared` | Zod スキーマ = API の契約、共有型（`Cell`、`Namespace`、`DdlOp`…）、CSV の読み書き | 依存なし |
| `packages/adapter` | `DatabaseAdapter` 契約と MySQL / PostgreSQL 実装、SQL 生成、値のワイヤー変換 | `mysql2` / `pg` はここだけ |
| `apps/api` | HTTP、セッション、監査ログ、エクスポート / インポートの組み立て | アダプター経由でのみ DB へ |
| `apps/web` | 画面。`hc<AppType>` の型でのみ API を呼ぶ | サーバー実装は型しか見ない |

用語: **`hc<AppType>`** は Hono の RPC クライアント（`hono/client` の `hc`）で、`AppType` は `apps/api/src/app.ts` が export するルート定義の型です。パス・パスパラメータ・リクエストボディに型が効きます（レスポンスの型は下の「逆引き」の例を参照）。**`Namespace`** は `{ database, schema? }` で、`schema` を持つのは PostgreSQL だけです。

## 3. アダプター層

**なぜ ORM を使わないか** — 接続先のスキーマが分かるのは実行時です（利用者が任意のデータベースを開く）。コンパイル時にスキーマを固定する ORM（Prisma など）は前提が合いません。必要なのは方言ごとの SQL 生成・カタログ問い合わせ・値のワイヤー変換だけで、それをドライバー（`mysql2` / `pg`）の上に薄く置いたのが `packages/adapter` です。

方言差を 1 か所に閉じ込めるのがこの層の目的です。`base.ts` は方言非依存のロジック（行キーの解決、閲覧と行の更新、接続の借用）を持ち、SQL コンソールの実行とキャンセルは `sql-console.ts` の `ScriptRunner` が、方言のドライバが満たす契約（`Conn` など）は `driver.ts` が担います。方言固有の SQL は `mysql/` と `postgres/` にだけ置きます。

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
  note for BaseAdapter "方言に依らない部分だけ: 行キーの決定、閲覧と行の更新、接続の借用。SQL コンソールの実行とキャンセルは ScriptRunner（sql-console.ts）に任せ、表の全件走査（iterateRows）は方言ごとに実装する（MySQL はキーセット、PostgreSQL はカーソル）"
  class MysqlAdapter
  class PostgresAdapter
  DatabaseAdapter <|.. BaseAdapter
  BaseAdapter <|-- MysqlAdapter
  BaseAdapter <|-- PostgresAdapter
```

- **契約の同一性は conformance テストが保証します。** `packages/adapter/src/test/conformance.ts` は 1 つのスイートを MySQL と PostgreSQL の両方に対して実行します（スイートは、グループごとの `test/conformance/*.ts` に分かれており、`conformance.ts` が元の順番で呼びます。あとのテストは前のテストが残したものを使うので、順番は変えません）。`ADAPTER_METHOD_NAMES` に載ったメソッドすべてに `describe('<method>')` があることは `test/spec-consistency.test.ts` が検査するので、載せた時点で自動的に両方言のテストになります。
- **SQL の組み立て**: 識別子は `quoteIdent` / `quoteTable`、値は `Params` のプレースホルダ。文字列補間が許されるファイルは `scripts/check-sql-safety.mjs` の許可リストが唯一の正です。
- **字句解析は 1 か所**: `sql/split.ts` が公開するのは `splitStatements`（1 文ずつ読む `statementSteps` も同じ走査）/ `stripComments` / `stripLeadingComments` / `setAssignments`（MySQL の `SET` 文から代入を取り出す。インポートの autocommit 判定が使う）の 4 つで、文の分割・先頭コメント除去・監査ログのマスクはすべてこれを通ります。リテラル・コメント・方言差（`#` は MySQL のみ、PostgreSQL はブロックコメントが入れ子、`E'…'` のエスケープ、`$tag$`）を知っているのは内部の `scanToken` だけです。なお読み取り文の判定（`base.ts` の `stripLiterals`）と監査ログのパスワード照合は、速度優先で別の正規表現を使っています。詳しくは下の「字句解析と文の分割」を参照。

### 字句解析と文の分割

`splitStatements` は入力を 1 度だけ走査して文に切ります。「SQL を `;` で split する」では済まない箇所が多いので、仕様は `test/split.test.ts` を正とします。

| 構文 | 扱い |
|---|---|
| 文字列・識別子リテラル | 方言ごとのエスケープを解釈（PostgreSQL の `E'…'`、`$tag$…$tag$`、MySQL の `\` エスケープ） |
| コメント | `--` / `/* */`（PostgreSQL は入れ子）/ `#`（MySQL のみ）。先頭コメントは行番号を保ったまま除去できる |
| `DELIMITER` | 行に単独で書かれたときだけ有効（mysqldump 互換）。状態は `state.delimiter` で呼び出し側に返る |
| ルーチン本体 | PostgreSQL の `BEGIN ATOMIC … END` は内側の `CASE … END` を数えて 1 文にまとめる。それ以外の本体は区切りで保つ（MySQL は `DELIMITER`、plpgsql は `$$`）。素の `BEGIN … END` は数えない |
| `COPY … FROM stdin` | 続くデータブロックを SQL として解釈せず、`\.` までを 1 つの塊として持つ（pg_dump の既定形式） |
| psql メタコマンド | `\restrict` / `\unrestrict` は捨て、それ以外は文として残す（実行時に `UNSUPPORTED`） |
| `SET sql_mode` | MySQL の `NO_BACKSLASH_ESCAPES` を追跡し、以降のリテラル解釈を切り替える（`@saved` 変数・`REPLACE`・`CONCAT` 経由も） |
| 途中で終わるファイル | `state.unterminated` で「コメントや文字列の途中で終わった」ことを返す |

**大きなスクリプトは配列にしない** — 64 MB のダンプの走査は約 1 秒かかり、文の配列はダンプの数倍のメモリを使います。インポートとスナップショットは `statementSteps` で 1 文ずつ読み、合間にほかのリクエストへ順番を譲ります（`apps/api/src/lib/pace.ts`）。

### 値のワイヤー形式

行は `Cell[][]`（カラム名が重複する JOIN 結果のため配列）で運びます。精度を落とさないことが最優先です。

```mermaid
flowchart LR
  db[("DB の値")] --> conv["driverValueToCell()"]
  conv --> nul["null / boolean<br/>そのまま"]
  conv --> num["number<br/>安全な整数・浮動小数"]
  conv --> str["string<br/>BIGINT / DECIMAL / 日時 / JSON"]
  conv --> bin["{ $bin } base64<br/>BLOB / bytea / BIT"]
  conv --> trunc["{ $text, length }<br/>表示上限超えのテキスト"]
  conv --> cutbin["{ $bin, size }<br/>表示上限超えのバイナリ"]
  nul & num & str & bin & trunc & cutbin --> ui["画面 / SQL 結果"]
  conv -. "UNCAPPED（テキスト・バイナリとも上限なし）" .-> dump["エクスポート"]
```

`{ $text }` と、`size`（値全体のバイト数）の付いた `{ $bin, size }` は**表示専用**で、書き戻せません（`InputCell` 型が受け付けず、`toDbValue` も拒否します）。**なぜ書き戻せなくしているか** — 切り詰めた値を編集できる型にすると、利用者が気付かないまま末尾を失った値で UPDATE してしまうためです。テキストの上限を付けるのは表示経路（行の閲覧と SQL 実行）だけで、そこだけが `DISPLAY` を渡します。カタログ読み取り（ビュー定義、ルーチン本体、`SHOW CREATE`）は既定で無制限、エクスポートは `UNCAPPED`（テキストもバイナリも無制限）です。

行キーの決め方も `base.ts` にあります（`resolveRowKey`）。主キー → NOT NULL な一意インデックス → PostgreSQL は `ctid` / MySQL は全カラム一致、の順です。ビュー・シーケンス、およびパーティションや継承の親テーブルは `none`（編集不可）になります — `ctid` は 1 つの物理リレーションの中でしか一意ではなく、親テーブルでは子ごとに重複するためです。

## 4. セッションと接続プール

```mermaid
stateDiagram-v2
  [*] --> 未ログイン
  未ログイン --> 認証中: POST /api/session
  認証中 --> 未ログイン: 認証失敗 / 許可外ホスト / 平文 HTTP / レート制限
  認証中 --> 有効: ping 成功・Cookie 発行（署名付き ID のみ）
  有効 --> 有効: リクエストごとに TTL 延長（スライディング）
  有効 --> 失効: TTL 切れ / DELETE /api/session /<br/>同一アカウントの上限超過・再ログイン
  失効 --> [*]: プール破棄
  note right of 有効
    資格情報はサーバー側のみ。
    プールはセッションごとに最大 4 接続、
    60 秒アイドルで切断（PostgreSQL は
    接続先データベースごとに 1 プール）。
  end note
```

Cookie には署名付きセッション ID しか入りません。資格情報は `apps/api/src/session/store.ts`（メモリ）または `sqlite-store.ts`（`SESSION_SECRET` 由来の鍵で暗号化）にだけ置きます。

プールはセッションごとに分かれているので、人数が増えると、DB サーバーの接続の上限に達します。そこで、プールから借りる前に、**サーバーごとの枠**（`packages/adapter/src/server-slots.ts`、既定 40）を 1 つ取ります。埋まっていれば順番を待ち、開いている接続が枠より多いあいだは、使い終えた接続を待機させずに閉じます。実行の取り消しは専用の接続を使うので、枠が埋まっていても届きます。

もう 1 つ、全員で分け合うのがメモリです。API は 1 プロセスなので、足りなくなると全員が切れます。画面に出す読み取りでは、長い値を、**ドライバーが 1 つ読むたびに**切り詰めて、残りを手放します（`sql/cells.ts` の `cutOnArrival`）。結果がそろってから切ると、8 MB の値が 25 行あるページで、1 人あたり 200 MB を抱えます。

永続ストア（SQLite / Redis）は、セッションのほかに 2 種類の「保存項目」を同じ暗号化テーブルに持ちます。`savedQueries` はアカウントごと（保存済みクエリ・エクスポートのテンプレート・個人設定・セントラルカラム・列の表示変換・SQL の履歴）、`sharedItems` は DB サーバー（種別・ホスト・ポート）の全アカウント共有（ユーザーグループ・変更の追跡・共有のブックマーク）です。持ち主はどちらも HMAC で、行の中身は行ごとに結合して封をします。上限は種類ごと（アカウント 200 件、サーバー 2,000 件）で、超えると古いものから消えます。メモリストアはどちらも持たず、前者はブラウザーに保存し、後者の画面は出しません。

## 5. リクエストの流れ

### 5.1 行の閲覧（ふつうの GET）

```mermaid
sequenceDiagram
  participant B as ブラウザ
  participant R as routes/databases.ts
  participant M as session/middleware.ts
  participant A as アダプター
  participant D as DB

  B->>R: GET /api/databases/:db/tables/:t/rows?…
  R->>M: requireSession（Cookie 署名検証・TTL 延長）
  M-->>R: session（adapter を持つ）
  R->>R: Zod で検証（BrowseQuerySchema）
  R->>A: browseRows(ns, table, opts)
  A->>D: describeTable（カラム・キー・制約）
  A->>D: SELECT …（表示上限つき）
  alt 絞り込みなし かつ 概算が 100,000 行超
    A->>D: COUNT を発行せずカタログの概算を使う
  else
    A->>D: COUNT(*)（LIMIT 100,001 で打ち切り → 「100,000 以上」）
  end
  A-->>R: ResultSet + total + count 種別 + キー情報
  R-->>B: JSON（BrowseResultSchema に一致）
```

**なぜ件数を 100,000 で打ち切るか** — 絞り込みつきの `COUNT(*)` はインデックスが効かないと全表走査になり、巨大テーブルでは 1 ページ表示のたびに DB を占有します。phpMyAdmin と同じく上限で数え止め、「100,000 以上」として返します（絞り込みがなければカタログの概算で足ります）。件数の種類は `CountKind`（`exact` / `estimate` / `lower_bound`）で画面まで運びます。

### 5.2 SQL 実行（ストリーミングとキャンセル）

```mermaid
sequenceDiagram
  participant B as ブラウザ
  participant R as /sql/stream
  participant A as アダプター
  participant D as DB
  participant C as キャンセル用接続

  B->>R: POST { sql, queryId }
  R-->>B: NDJSON ヘッダー（chunked）
  R->>A: executeSql(sql, { queryId, onResult })
  loop 文ごと（executeSql の中）
    A->>D: 1 文実行
    A-->>R: onResult(StatementResult, index)
    R-->>B: {"type":"result","index":i,…} を 1 行
  end
  R-->>B: {"type":"done", openTransaction} または {"type":"fatal"}
  Note over R,B: 15 秒ごとに空行（プロキシ対策のハートビート）。<br/>ブラウザが切断すると R が cancelQuery を呼ぶ
  B->>R: POST /sql/cancel { queryId }
  R->>A: cancelQuery
  A->>C: KILL QUERY / pg_cancel_backend
  C->>D: シグナル
  A-->>R: 中断されたか（ループの終了を待って判定）
  R-->>B: {"cancelled": true}
```

### 5.3 DDL とアカウント操作（プレビュー必須）

```mermaid
sequenceDiagram
  participant U as 利用者
  participant W as usePreviewFlow
  participant P as /ddl/preview または /users/preview
  participant E as /sql または /users/execute

  U->>W: フォーム送信
  W->>P: op（Zod で検証）
  P-->>W: 生成された SQL（パスワードはマスク）
  W-->>U: ダイアログで SQL を提示（危険な操作は名前の再入力）
  U->>W: 実行を確認
  alt DDL
    W->>E: POST /sql（プレビューした SQL をそのまま）
  else アカウント操作
    W->>E: POST /users/execute（op を送り、サーバーが SQL を再生成）
  end
  E-->>W: 文ごとの結果（アカウント操作は rolledBack も）
```

**プレビューを経ない実行 UI を作らないこと**が不変条件です（`.claude/rules/api-routes.md`）。

実行のしかたは 2 通りに分かれます。DDL はプレビューで見せた SQL をそのまま `/sql` に送ります（利用者が見た文と実行される文が同一であることを優先）。アカウント操作は SQL を送り返さず、`/users/execute` が `op` から組み立て直します — プレビューではパスワードを `****` にマスクしているので、そのまま送り返せる文が手元にないためです。

## 6. エクスポートとインポート

エクスポートは**ストリーミング**です。1 テーブルずつカタログを読み、500 行ずつ流します。ダンプを上から順に流し込めば復元できることが要件なので、セクションの並び順そのものが仕様です（親テーブル → 子テーブル、テーブル → 外部キー → ビュー、の順に依存を解いていきます）。

```mermaid
flowchart TD
  s1["ヘッダー / 前文"] --> s2["Drop（PostgreSQL、依存の逆順に 1 トランザクション）"]
  s2 --> s3["シーケンス定義"]
  s3 --> s4["ルーチン（文字列本体・テーブル非依存）"]
  s4 --> s5["テーブル（親→子、CREATE + INSERT + シーケンス前進）"]
  s5 --> s6["外部キー"]
  s6 --> s7["シーケンス現在値 → OWNED BY"]
  s7 --> s8["ビュー / 行型に依存するルーチン（依存順）"]
  s8 --> s9["マテリアライズドビューの REFRESH"]
  s9 --> s10["トリガー・イベント"]
  s10 --> s11["完了マーカー（N objects）"]
```

ダンプの出力は続く段で仕上げます（`lib/export-package.ts`）: ファイル名のテンプレート → 文字コード（書き出した文字を読み戻して比べ、表せない文字は `?` にせずエクスポートを止める）→ gzip / ZIP（どちらもストリームのまま。ZIP は `lib/zip.ts`）。行の範囲は `iterateRows` だけを差し替えたアダプター（`withRowRange`）で、どの形式にも同じ効き方をします。形式ごとの本体は `export.ts`（SQL・CSV・JSON・XML・YAML）、`export-documents.ts`（Markdown・LaTeX・Texy!・MediaWiki・HTML）、`export-office.ts`（ODS・ODT・DOCX）です。

SQL のインポートは、文を数えてから、もう一度読みながら 1 文ずつ実行します。ラッパー文を前後に足し、1 スクリプトとして扱います。

```mermaid
flowchart LR
  file["アップロード"] --> dec["decodeUpload<br/>UTF-8 検証"]
  dec --> split["statementSteps<br/>1 回目: 数えて終わり方を見る"]
  split --> wrap["wrapScript<br/>FK 無効化 / BEGIN / 終端子 / COMMIT"]
  wrap --> exec["executeSql<br/>2 回目: 読みながら実行"]
  exec --> prog["onResult → 進捗 NDJSON"]
  exec --> sum["RunSummary<br/>来た順に集計"]
  sum --> warn["runWarnings<br/>CANCELLED / ROLLED_BACK…"]
```

アップロードは `import-run.ts` の `prepareImport` が先に開きます（gzip・ZIP を展開し、文字コードを UTF-8 に直す。展開後の大きさに上限）。展開は別のスレッドで行い（`zlib` の非同期版）、文字コードの変換は 1 MB ずつ進めて合間に順番を譲ります（`decode.ts`。区切りは改行の直後に置く：iconv-lite は、文字の途中で区切ると Big5 の文字を落とす）。その先は SQL が `importSql`、そのほか（CSV・ODS・XML・MediaWiki の表）が `importRows` で、後者は形式ごとの読み手が `RowsSource`（見出し + 行）に揃えるので、テーブルの作成（値から型を推定）・重複キーの扱い・行の飛ばし方は 1 か所です。サーバー全体のインポートは同じ経路を、データベースを持たない名前空間（`serverNamespace`）で走らせます。

**なぜ 2 回読むか** — 進捗の全体数と、閉じていないコメントや空のファイルの拒否は、実行の前に要ります。読み直しは 64 MB で約 1 秒ですが、文も結果も溜めずに済みます（`ExecuteOptions.statements` に読みながら渡し、`keepResults: false` で結果を返させません）。行の取り込みも同じ考えで、使うたびにファイルを読み直します。1 回目の読み（文を数えている間）は、アダプターがまだ実行を知らないので `cancelQuery` では止まりません。その間と、その前の展開・変換の間の「中止」は `import-stop.ts` の `EarlyStop` が受け、文を 1 つも渡さずに終わります（`/sql/cancel` は、先にこちらを見てからアダプターに尋ねます）。

## 7. 画面側

- ルーティングは TanStack Router（`apps/web/src/routes`、`routeTree.gen.ts` は生成物）。サーバー状態は TanStack Query が唯一の持ち主です。フォームは初期値として一度だけクエリの値を写しますが、**`useEffect` で再同期はしません**（別の対象に切り替わったときは state-from-props パターンで作り直します）。
- `features/*` は互いを直接 import しません（共有は `components/` と `lib/`）。
- UI 文字列は `config/locales/` にのみ置き、`locale.*` で参照します。初回表示が使う文字列（ログイン画面・エラー画面・タブ・エラーの文言）は `{ja,en}.ts`、ログインの先の画面の文字列は `screens-{ja,en}.ts` です。後者は `/_app` ルートの `beforeLoad` が読み込み（`config/locale-screens.ts` の `loadScreenStrings`）、ルーターは `beforeLoad` が終わってから画面のチャンクを読むので、画面のモジュールの先頭の `const t = locale.x` にも間に合います。画面の文字列を読むモジュールは `locale` を `@/config/locale-screens.ts` から import します（`locale.ts` の `locale` の型には初回表示の分しかないので、取り違えは型エラーになります）。`en.ts` は `satisfies Locale`、`screens-en.ts` は `satisfies ScreensLocale` で日本語版と同じ形であることが型で保証されます。
- 表示言語は「利用者の選択 → ブラウザ言語 → 日本語」の順に決まり、切り替え時はページを再読み込みします（各モジュールが読み込み時に一度だけ `locale` を読むため）。
- **言語を足す手順**: ① `config/locales/xx.ts` と `screens-xx.ts` を作り、`ja.ts` / `screens-ja.ts` と同じ形ですべての文字列を訳します（`satisfies Locale` / `satisfies ScreensLocale` で漏れは型エラーになります）。② `config/locale.ts` の `LOCALE_NAMES` に `xx: '表示名'` を、`LOADERS` に読み込みの 1 行を、`config/locale-screens.ts` の `LOADERS` にも 1 行を足します（足し忘れると型エラー）。③ `config/locale.test.ts` の `LOCALES` に足します（全キーと関数の引数の数が `ja` と同じであることを確かめます）。④ `bun run check`。切り替えの選択肢には自動で出ます。サーバー側に言語の一覧はなく、アカウントの設定に保存するときは 2〜3 文字の小文字であることしか見ません。

## 8. 品質ゲート

```mermaid
flowchart LR
  subgraph local["ローカル"]
    pc["pre-commit<br/>lint + 変更テスト + CLAUDE.md の件数同期"] --> pp["pre-push<br/>check:static"]
  end
  subgraph ci["CI"]
    chk["check（型 / lint / テスト / 静的検査）"]
    int["integration<br/>MySQL 8.0+PG 14 / 8.4+PG 17"]
    ma["integration-mariadb<br/>10.11 / 11"]
    e2e["e2e<br/>Chromium / axe / WebKit を別ジョブで並べて"]
    build["build（Docker / size）"]
    lh["lighthouse（警告のみ）"]
    chk --> int & ma & e2e & build & lh
  end
  pp --> chk
```

pre-push のテストは、マシンが忙しいとき（別の worktree やセッションのテストが同時に走っているとき）、同時に走らせるワーカーの数を減らします（`vitest.config.ts` の `localMaxWorkers`、計算は `scripts/test-workers.mjs`）。Vitest の既定は「CPU 数 − 1」個のプロセスで、それが何本も重なるとメモリが足りずにスワップし、ワーカーが Vitest の起動待ち（60 秒、設定できない）に間に合わず「Failed to start forks worker」で落ちていました。減らす条件は 2 つで、両方に当たれば小さいほうにします。1 つは、ほかに `vitest run` が動いていること（`ps` で数える。どの worktree のものも）で、そのときは「CPU 数 − 1」を走っている本数で割ります（最低 2）。直近 1 分の負荷は 1 分ほど遅れるので、同じ瞬間に始めた何本かは、負荷だけではお互いが見えないためです。もう 1 つは、直近 1 分の負荷が CPU 数の半分以上のことで、そのときは残りの CPU 数（最低 2）にします。どちらにも当たらなければ既定のままです。CI は既定のままです。`TEST_MAX_WORKERS=<n>` で上書きできます。

静的検査（`check:static`）には、構造を守る自前の検査も入っています: 依存の向き（`check:arch`）、SQL の組み立て（`check:sql-safety`）、doc コメントの位置（`check:doc-comments`）、**ファイルの長さ（`check:file-size`）**。最後のものは、800 行を超えるファイルを落とします（読む人が頭に収められる量を超えるため）。すでに超えている少数のファイルは `scripts/file-size-baseline.json` に理由つきで記録してあり、増やすと落ち、縮めたら基準線を下げます（`bun run check:file-size -- --update-baseline` は下げるだけで、追加も引き上げもしません。それは、ファイルを分けるか、理由を書いて手で足す、という人の判断にします）。生成物と文言の表は除外です。

**アダプターの外で、DB の種類を尋ねる場所（`check:dialect-leaks`）**も、数えて、増やさない検査があります。アダプターがあるのは、MySQL か PostgreSQL かを、ほかの層が知らなくて済むようにするためです。API や画面にある `dialect === 'postgres'` の 1 つ 1 つは、「知ってしまっている」場所で、3 つ目の DB を足すときは、そのすべてを探すことになります。そこで、ファイルごとの数を基準線（`scripts/dialect-leaks-baseline.json`）に置き、**増えると落ち、減ったら基準線を下げます**（`-- --update-baseline` は下げるだけ）。減らすには、違いを能力（`packages/shared/src/capabilities.ts`）として表すか、アダプターの `ddl` や `export` に仕事を移します。テスト、アダプターの方言ごとのディレクトリ、偽のアダプター、言語の文言は数えません。

**入力しだいで極端に遅くなる正規表現（`check:regex`）**も、検査が止めます。API は 1 つのスレッドで動くので、1 つの正規表現が長い文字列で行き詰まると、全員の応答が止まります。API と `packages` では、時間が入力の長さより速く増えるものを、画面側では、指数的に増えるものだけを落とします。直し方は、一度の走査（`scanToken` など）に置き換えるか、繰り返しの中身が互いに重ならないように書くことです。長い入力が届かないと言えるときだけ、理由を添えて `scripts/check-regex.mjs` の `ACCEPTED` に足します。

サーバー側（`packages/shared`・`packages/adapter`・`apps/api`）には、テストが実行する範囲の**下限**（`check:coverage`）もあります。単体テストと、実際の DB のテストを合わせて測り、`scripts/coverage-baseline.json` の、ファイルごとの割合と比べます。割合は 2 つで、**文**（実行された割合）と**分岐**（`if` の両側、エラー経路が通った割合。ハッピーパスだけのテストが取り残す、弱いほうの数字）です。基準線にあるファイルがどちらかで 10 ポイントより下がる（テストが何かを押さえなくなった、またはテストなしにコードが増えた）か、基準線にない新しいファイルが、文で 60%・分岐で 50% を下回ると落ちます。DB が要るので、`check:static` ではなく、CI の `integration` ジョブで回ります（`bun run check:coverage`）。基準線は上げるだけです（`-- --update` は新しい最高値と新しいファイルを足し、下げません。下げるのは、理由を書いて手で）。10 ポイントは、CI の 2 つの DB のバージョンが少し違う分岐を通るための余裕で、狙いは、テストされていたファイルが、されなくなるのを見つけることです。

カバレッジは「実行された」ことしか示さないので、**試験が間違いに気づくか**は、変異試験（`bun run mutation`、Stryker）で見ます。コードを少しずつ壊し（条件を反転する、文を消す、演算子を替える）、試験が落ちるかを数えます。生き残った変異は、試験がコードを通っているのに、確かめていない場所です。対象は `stryker.config.mjs` の重要なファイルだけで、数十分かかるので CI には入れず、点数は見て判断します（最初の測定では、識別子の長さの検査の変異の 4 割が生き残り、そこから、改名・複製の先のアカウント名を上限で確かめていない不具合が見つかった。DDL の組み立て（`mysql/ddl.ts`・`postgres/ddl.ts`・`sql/ddl-common.ts`）は 78.9% から 98% になり、残りは結果の変わらない書き換えが大半。アカウントのビルダー（`mysql/users.ts`・`postgres/users.ts`）と、条件・結合・セルの変換などの SQL の補助は 64% から 99% になった。ダンプの出力（`sql/export.ts`・`mysql/export.ts`・`postgres/export.ts`）と、PostgreSQL の作成文・読み取りは 23% から 96% になった。ログイン前後の守り（`totp.ts`・`allowlist.ts`・`rate-limit.ts`）、エラーの変換、取り込みの型推定（`infer-type.ts`、試験が 1 つもなかった）は 60% 前後から 97% になった。アダプターの本体（`mysql/adapter.ts`・`postgres/adapter.ts`）は、実機の試験を足して測ると 67% で、プールの設定・接続の準備・全表スキャン・失敗の分岐が確かめられていなかった。接続を偽物に差し替えた試験で、それぞれ 96%・97% になった。アダプターの共通部分（`base.ts`）は 76% から 96%、SQL コンソール（`sql-console.ts`）は 75% から 87%（残りは取り消しの競合で、台本では確かめにくい）。API の設定と守り（`config.ts`・`docker-discovery.ts`・`snapshots.ts`・`routes/session.ts`・`routes/second-factor.ts`）、エクスポートとインポートの組み立て（`export-*.ts`・`import*.ts`）、web の補助（`shortcuts.ts`・`account-prefs.ts` など）は 30〜90% から 90〜100% になり、その途中で、送信に失敗したお気に入りの削除が復活する、閉じていない文字列のパスワードが監査ログと画面に途中まで残る、`@DATABASE@` のファイル名にデータベース名が二重に付く、の 3 つの不具合が見つかった）。

テストの層は下から: ユニット（`sql/split`、DDL スナップショット、web の純粋関数）→ **conformance**（実 DB、両方言で同一スイート）→ API 統合（実 DB、ルート単位）→ E2E（Playwright、機能 / a11y / ビジュアル）。

## 9. 逆引き: どこを変更するか

| やりたいこと | 触る場所 | 併せて必要なこと |
|---|---|---|
| API に項目を足す | `packages/shared/src/schemas/*` → `apps/api/src/routes/*` → web | Zod を先に定義。web は `hc<AppType>` 経由 |
| アダプターにメソッドを追加 | `types.ts` → `base.ts` / `mysql/*` / `postgres/*` | 足す前に、既存のメソッドで足りないか確認（例: `tableStats` はすでに `indexBytes` を返す）。`ADAPTER_METHOD_NAMES` と conformance の `describe`、両方言で通す。`testing/fake-adapter.ts` に実装し、`apps/api/src/lib/audit.ts` の `AUDITED_METHODS`（データ・構造・アカウント・サーバー状態を変えるもの）か `PASSTHROUGH_METHODS` に分類する（`audit.test.ts` が網羅性を検査） |
| フィルターの演算子を足す（例: `not_starts_with`） | `packages/shared/src/schemas/browse.ts`（`FilterOpSchema`。値がいらない、またはリストを取る演算子なら `NO_VALUE_OPS` / `LIST_OPS` も）→ `packages/adapter/src/sql/conditions.ts`（`FILTER_SQL` は型が強制する。文字列の形で比べるなら `TEXT_OPS`、単純な比較でなければ `conditionSql` の分岐）→ `testing/fake-adapter.ts` の switch → 両方の locale の `search.ops` | 画面の部品は変えない（`SearchForm` と `QueryBuilderCriteria` は `FilterOpSchema.options` を回す）。テスト: `sql/conditions.test.ts` の `TEXT_OPS` の期待値（わざと固定してある）と、conformance の `browse-and-insert.ts`・`search-and-query.ts`。文書: `docs/user-guide.md` の「検索」の行（と英訳）、`CHANGELOG.md`。方言ごとの差は `mysql/` と `postgres/` ではなく `sql/conditions.ts` に出る（フックは `ConditionHooks`） |
| DDL 操作を追加 | `packages/shared/src/schemas/ddl.ts` → `*/ddl.ts` → web のフォーム | `test/ddl.test.ts` の `SAMPLE_OPS` に両方言のスナップショット、プレビュー経由の UI。SQL がサーバーの状態に依存する操作（`copyTable` の列、`renameDatabase` / `copyDatabase` のテーブル一覧）は、アダプターの `prepareDdl`（`packages/adapter/src/{mysql,postgres}/prepare-ddl.ts`）が、SQL を組み立てる前に埋める（ルートは呼ぶだけ）。**`renameDatabase` / `copyDatabase` のテーブル一覧は、依頼に含まれていても上書きする**。ただし、依頼時点の一覧や権限で見える範囲に依存する破壊的な文は組み立てない — MySQL の名前変更が元のデータベースを DROP しないのはそのため（見えないルーチン・イベントや、確認後に作られたテーブルを巻き込む） |
| 画面の文言を変える | `config/locales/screens-ja.ts` と `screens-en.ts`（初回表示の分は `ja.ts` と `en.ts`） | 両方に同じキーを足す（`locale.test.ts` が形の一致を検査）。コンポーネントへの直書きは禁止 |
| ドキュメントを直す | `docs/*.md`（日本語が原文） | `docs/en/` の対応ファイルも翻訳し、`bun run docs:sync` でハッシュを打ち直す（`bun run docs:i18n` が追随を検査） |
| 表示言語を追加する | `config/locale.ts` の `LOCALE_NAMES` / `LOADERS`、`config/locale-screens.ts` の `LOADERS`、`locales/<code>.ts` と `locales/screens-<code>.ts`、`locale.test.ts` の `LOCALES` | `ja.ts` が型の出どころ。新しい表は `satisfies Locale` を付ける（手順は §7） |
| 色・見た目を変える | Tailwind のクラス | `dark:` 対応を必ず付ける |
| 環境変数を追加 | `apps/api/src/config.ts` | `.env.example` と `docs/deployment.md` の表を同時に更新（英訳も。`bun run docs:i18n` が検査します） |
| 新しい型のサポート | `docker/fixtures/*` → `*/values.ts` → conformance | `bun run db:reset`、両方言の `typesRow1` |
| テーブルの図に、強調と段送りで何かを見せる | `components/schema-diagram/`: `overlay.ts` の `OverlayStep` を段ごとに作り、`SchemaDiagram` の `overlay`・`useStepPlayer`・`StepNarration` に渡す（例: `features/browse/delete-impact.ts`、`features/sql/plan-steps.ts`） | 図と同じ内容を `StepNarration` の文でも出す（スクリーンリーダーはそちらを読む）。動かさない図は `onMove` を渡さない（`role="img"` になる）。関係するテーブルだけの図は `diagramFor` |
| 実行計画の読み方を直す・サーバーの形を足す | `packages/adapter/src/{mysql,postgres}/explain.ts`（共通の `PlanNode` に直す） | 実サーバーで採った計画を `packages/adapter/src/test/explain-plans/` に置いて単体テストする。MySQL 系は形式 1・形式 2（MySQL 9）・MariaDB の 3 つ（`.claude/rules/adapter.md` の「MySQL 9 と EXPLAIN」）。実際に走らせて計った計画（`analyzePlan`）は `*-analyze.json`（段ごとの `actual`） |

### 例: `GET /api/server/info` のレスポンスに項目を足す

型がどこからどこへ流れるかは、一度手を動かすのが早いです。`ServerInfo` に `timezone` を足す場合:

1. `packages/shared/src/schemas/server.ts` の `ServerInfoSchema` に `timezone: z.string().nullable()` を足す（契約はここが唯一の正）
2. `packages/adapter/src/{mysql,postgres}/server.ts` の `serverInfo()` が返す値に足す。戻り値の型は shared から来ているので、**片方だけだと typecheck が落ちます**
3. `packages/adapter/src/test/conformance/server.ts` の `describe('serverInfo')` に両方言の検証を足し、`testing/fake-adapter.ts`（API テストが使うインメモリ実装）にも値を入れる
4. `apps/api/src/routes/server.ts` は変更不要 — ルートはアダプターの戻り値をそのまま返し、**レスポンスを実行時に検証しません**。形を守るのは `apps/api/src/app-server.test.ts` の `ServerInfoSchema.parse(...)` です
5. `apps/web`: `lib/queries/` の各ファイルが `unwrap<ServerInfo>` のように shared の型を明示しています（`hc` の型が効くのはパス・パラメータ・ボディまでで、レスポンスは `unwrap<T>` に渡した型になります）。表示側と `config/locales/screens-{ja,en}.ts` のラベルを足す（ログインの先の画面なので。初回表示の文字列だけが `{ja,en}.ts`）
6. `bun run check` → `bun run db:up && bun run test:integration`

詳細な手順とチェックリストは [CLAUDE.md](../CLAUDE.md)（Compact Instructions）と `.claude/rules/` にあります。
