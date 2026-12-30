---
paths:
  - "packages/adapter/**"
---

# Adapter 層のルール

`DatabaseAdapter` は MySQL と PostgreSQL を同じ契約で扱う。方言差は **必ず** 方言ディレクトリ（`mysql/`, `postgres/`）に閉じ込め、`base.ts` は方言非依存に保つ。

## 変更時の必須手順

1. `types.ts` の `DatabaseAdapter` にメソッドを足す前に、既存のメソッドで足りないか確認する（例: `tableStats` はすでに `indexBytes` を返す）。足すなら、`ADAPTER_METHOD_NAMES` にも追加し、`testing/fake-adapter.ts` に実装し（API のテストが使う）、`apps/api/src/lib/audit.ts` の `AUDITED_METHODS` か `PASSTHROUGH_METHODS` に分類し（`audit.test.ts` が検査）、`test/conformance/` の該当するグループのファイル（`catalog` / `search-and-query` / `browse-and-insert` / `row-edits` / `sql-console` / `dump-and-export` / `row-identity-and-export` / `server` / `accounts` / `ddl-*` …）に `describe('<method>')` を書く（spec-consistency が検出）。グループは `test/conformance.ts` が元の順番で呼ぶ（あとのテストは前のテストが残したものを使うので、順番を変えない）。メソッドではなく「サーバー側で接続が切られたとき」を守る `connection-loss`（管理者の KILL / `pg_terminate_backend` を、別のアダプターから発行して再現する。コンテナは止めない）が最後にある。実行中の文は `CONNECTION_FAILED` で終わり、プールが死んだ接続を取り替えて次の要求が通ることを確かめる
2. SQL の組み立て前に、サーバーの状態を読んで埋めるもの（`copyTable` の列、`setDatabaseCollation` の表、`renameDatabase` / `copyDatabase` の中身）は、`DatabaseAdapter.prepareDdl`（`mysql/prepare-ddl.ts` と `postgres/prepare-ddl.ts`）に書く。API のルートに方言ごとの分岐を書かない（`check:dialect-leaks` が増えると落ちる）。方言の違いが複数の場所で要るなら、`packages/shared/src/capabilities.ts` に名前を付ける
3. `DdlOp` を追加したら、`test/ddl.test.ts` の `SAMPLE_OPS` に両方言のスナップショットを追加する
4. 方言ファイルを片方だけ変更しない。`mysql/x.ts` を触ったら `postgres/x.ts` の同等箇所を確認する
5. 新しい型の扱いを変えたら `docker/fixtures/*` と各 `*.integration.test.ts` の `typesRow1` を更新する
6. 検証は `bun run test`（ユニット）→ `bun run db:up && bun run test:integration`（両 DB の conformance）
7. **`base.ts` は 800 行の上限に近い**（800 を超えると `check:file-size` が落ちる）。メソッドの本体（SQL の組み立てとたどる処理）は `sql/<名前>.ts` の関数に置き、`base.ts` には接続を借りて呼ぶ数行だけを書く（例: `deleteImpact` → `sql/delete-impact.ts`、`checkReferences` → `sql/references.ts`）
8. **監査の分類**: `AUDITED_METHODS` は、データ・構造・アカウント・サーバーの状態を変えるメソッド。利用者の SQL を受け取っても、文を実行せず、トランザクションを必ず取り消すもの（`explainPlan`）は `PASSTHROUGH_METHODS`。ただし MySQL / MariaDB の `explainPlan` は READ ONLY にできない（DML の EXPLAIN を拒むため）ので、オプティマイザが定数に畳む関数の、取り消しで戻らない書き込み（MyISAM の表、`SET GLOBAL` など）は監査に残らない。めったに起きないとして受け入れている。文を実際に走らせて計る `analyzePlan` は、読むだけの文に限って READ ONLY の中で取り消すが、サーバーの時間を使うので `AUDITED_METHODS` に入れる（記録は長さと時間の上限だけで、文は残さない）

## SQL 組み立て

- 識別子は `quoteIdent` / `quoteTable`、値は `Params.add()` のプレースホルダ。文字列補間で値を埋め込まない
- SQL テンプレート補間が許されるのは `base.ts`, `sql/*`, `*/{ddl,adapter,export,users,server,create-statements}.ts`, `mysql/scan.ts`, `mysql/routines.ts`（許可リストは `scripts/check-sql-safety.mjs` が正）。それ以外で `.query()` に渡すテンプレートは UPPER_CASE の SQL 定数の合成だけが許され、値をクォートに隣接させる補間はどこでも禁止
- イントロスペクションは information_schema / pg_catalog を **静的 SQL + パラメータ** で問い合わせる

## 値のワイヤー規則

| 種別 | 形 |
|------|----|
| INT/FLOAT/DOUBLE、安全範囲の BIGINT | `number` |
| 安全範囲外の BIGINT、DECIMAL、日時、JSON、ENUM/SET、配列 | `string`（DB が返すテキストそのまま。TZ 変換しない） |
| BLOB/bytea/BIT | `{ $bin: base64 }`。表示で 64KB を超えたら先頭だけの `{ $bin, size }`（`size` は全体のバイト数。書き戻せない） |

## 行の同一性

PK → NOT NULL 一意キー → PG は `ctid`、MySQL は全カラム一致 + `LIMIT 1`。UPDATE/DELETE はトランザクション内で `affectedRows === 1` を検証し、違えばロールバックして `KEY_MISMATCH`。既知の限界: `ctid` は物理位置なので、対象行が他セッションで更新・削除され VACUUM 後にスロットが再利用されると、古い `ctid` が別の行に一致しうる（`affectedRows === 1` では検出できない）。設計上受け入れており、UI は主キーのないテーブルの編集前に再読み込みを促す。

## SQL コンソールの行数上限

PostgreSQL は読み取り文を `SELECT * FROM (...) AS _tsmyadmin LIMIT maxRows+1` に包む（`wrapReadOnly`。リテラル・コメント内の DML キーワードは無視）。MySQL / MariaDB はスクリプト開始時に `SET SESSION sql_select_limit = maxRows+1` を発行する（`capResultRows`）。文が自分で `LIMIT` を書いている場合だけ派生テーブルにも包み、ラッパー固有のエラー（`WRAPPER_ONLY_ERRORS`）が出たら包まずに再実行する。既定で包まないのは、派生テーブルが MariaDB では内側の ORDER BY を落とし、MySQL では重複カラム名やトップレベル専用の修飾子を拒否するため。`sql_select_limit` はトップレベルの結果セットだけを制限し、リセットで既定に戻る。

## エクスポートの走査（`iterateRows`）

MySQL はキーセットページング（PK / NOT NULL ユニークキーで `WHERE (k) > (last) ORDER BY k LIMIT n`、キーがなければ `conn.stream` で 1 行ずつ受け取り `batchSize` 単位でまとめる。全件をメモリに載せることはない）。PostgreSQL はサーバーサイドカーソル（`DECLARE ... NO SCROLL CURSOR FOR SELECT ... FROM ONLY t`、`FETCH n`）で、キーの有無に関わらず O(N)・メモリはバッチ 1 つ分。`ONLY` により継承の親テーブルは自分の行だけを出す（pg_dump と同じ）。パーティション親（`relkind = 'p'`）は `ONLY` だと空になるので付けない。行の同一性（ブラウズ）はパーティション親（`partitioned`）と継承の親（`hasChildren`）で `ctid` を使わず `none`（編集不可）にする。述語つき（部分）ユニークインデックスも行を特定できないので主キー代わりには使わない。

## DDL 本体の区切り文字（DELIMITER・末尾コメント）

MySQL の DELIMITER 切り替え（`packages/shared/src/sql-script.ts`）で本体（`createRoutine`/`createTrigger`/`createEvent`）を区切り文字で包むときは、閉じ記号の前に **改行を挟む**。改行なしで直接連結すると、本体の最後の行が `--` / `#` の行コメントで終わっている場合に閉じ記号がそのコメントへ吸収され、`sql/split.ts` の `splitStatements` が区切りを認識できず、実行時にだけ構文エラーになる（プレビューでは正しく見える生成 SQL が壊れる）。この種の変更をするときは、本体が行コメントで終わるケースを `sql-script.test.ts` と `test/conformance/ddl-*.ts` の createRoutine/createTrigger/createEvent のテストに必ず含める（PostgreSQL の `dollarQuoted()` は閉じタグの前に改行を挟んでおり同じ問題は起きない）。

## 接続の返却

`executeSql`（実体は `sql-console.ts` の `ScriptRunner.execute`）はユーザー SQL の後に `finally` で `ROLLBACK` → `Conn.reset()`（MySQL: `COM_RESET_CONNECTION` + `SET NAMES utf8mb4`、PostgreSQL: `DISCARD ALL`）を必ず行う。ただしキャンセルされた実行だけは例外で、`reset()` せず `discard()` して接続を捨てる（飛んでいる KILL / cancel シグナルが次の借り手に当たらないようにするため）。`ROLLBACK` と `reset()` の最中にキャンセルが来た場合に備え、`reset()` のあとにもう一度確かめて捨てる（確認から返却までの間に I/O を挟まないこと。キャンセル側は信号を送る前に専用の接続を開くので、それ以降に来たキャンセルは終わった実行を見て何も送らない）。セッション変数・ロール・ユーザー変数・一時テーブルがプールの次の借り手に漏れてはならない（conformance の「does not leak session state」が検証）。

PostgreSQL は、表の構造を読む文（`PG_DESCRIBE_TABLE`）を、接続ごとに名前付きの準備済み文として持つ（`QueryOptions.prepared`。実行より計画づくりのほうが長く、表を開くたびに払っていたため）。名前は `tsmyadmin_<名前>_<リセットの回数>` で、`reset()`（`DISCARD ALL` は準備済みの文も消す）のたびに変わる。サーバーが名前を拒んだ接続（文を保てないプーラー越しなど。SQLSTATE 26000 / 42P05）は、それ以降は名前なしで送る。`prepared` に渡すのは定数だけで、何度も同じ文を別の引数で送るものに限る（MySQL は無視する）。

`base.ts` は接続ごとに statement timeout をキャッシュし（`appliedTimeout`、`Conn.id` がキー）、方言は現在の DB / `search_path` をキャッシュする（`Conn.forget()` で破棄）。方言実装の契約: `id` はチェックアウト間で安定していること（mysql2 の promise ラッパーは毎回新しいオブジェクトなので、MySQL は `conn.connection`（コア接続）をキーにする）、`reset()` は失敗時に接続を破棄対象にすること、ユーザー SQL の前に `forgetSessionState` が呼ばれることを前提にキャッシュを持つこと。

## MariaDB

MySQL アダプターは MariaDB 10.11 / 11 でも動く（CI の `integration-mariadb` ジョブが mysql:8.0 / 8.4 とは別に 10.11 と 11 の両方で conformance を回す。検証済みバージョンの一覧は `docs/deployment.md` が唯一の正）。差分はすべて「まず MySQL の形を試し、特定のエラーで MariaDB の形に切り替えて記憶する」方式で吸収する: `max_execution_time` → `max_statement_time`（`ER_UNKNOWN_SYSTEM_VARIABLE`）、`STATISTICS.EXPRESSION` → `NULL`（`ER_BAD_FIELD_ERROR`）、`mysql.user.account_locked` → `global_priv` の JSON（`ER_BAD_FIELD_ERROR`）。`max_statement_time` は SELECT 以外も制限する（PostgreSQL の `statement_timeout` と同じ意味）。`SHOW GRANTS` に含まれるパスワードハッシュは取り除いて返す。MariaDB の SEQUENCE は `TABLE_TYPE = 'SEQUENCE'` を `kind: 'sequence'` に写し、`showCreateTable` は `SHOW CREATE SEQUENCE` と `next_not_cached_value` からの `ALTER SEQUENCE … RESTART WITH` を返す（テーブル既定値の `nextval(\`db\`.\`seq\`)` はデータベース名を落とす）。PACKAGE / PACKAGE BODY は `kind: 'package' | 'package body'` として一覧に含め、`SHOW CREATE PACKAGE [BODY]` で定義を返す（作成 UI はない）。`listDependencies` は MariaDB に `VIEW_TABLE_USAGE` がないので null を返し、ダンプはビュー定義の参照で並び順を決める。MariaDB 固有の errno（1969、4000 番台）は mysql2 に名前がないか MySQL 8 の別の名前が当たっているため、最初の接続で `SELECT VERSION()` を見て MariaDB と分かったときだけ `toAdapterError` が `MARIADB_ERRNO_NAMES` / `ER_<errno>` に置き換える。PACKAGE のダンプは CI の MariaDB 11 で検証している（`SHOW CREATE PACKAGE` が sql_mode に依存しない 11.4 以降を前提）。MySQL 8 では接続ごとに `information_schema_stats_expiry = 0` を設定し、AUTO_INCREMENT・行数・サイズが 24 時間キャッシュされないようにする。

MySQL は接続セットアップ（`USE` と同時）でセッションの `sql_mode` から `NO_BACKSLASH_ESCAPES` を外す。mysql2 の `query()` は値をクライアント側でバックスラッシュエスケープするため、このモードのサーバーではプレースホルダが壊れる（conformance の「keeps placeholder values safe under a global NO_BACKSLASH_ESCAPES」）。`reset()` 後はグローバル値に戻るので、`forget()` により次の借用で再適用される。

## MySQL 9 と EXPLAIN

- MySQL 9 は `explain_json_format_version = 2` が既定で、`EXPLAIN FORMAT=JSON` の形が 8.0 / 8.4 と違う（`query_plan` の `inputs` の木。表名と別名が両方入る）。UPDATE / DELETE では計画が出ない（`<not executable by iterator executor>`）ので、`explainPlan` はセッションの変数を 1 にして読み直し、`DEFAULT` に戻す（`mysql/explain.ts` の `needsFormat1`）
- 形式 1（8.0 / 8.4）と MariaDB の `table_name` は**別名**（`u`）で、表名が入らない。文の FROM / JOIN / UPDATE / INTO から表名に戻す（`sql/table-aliases.ts`。派生表は戻せない）
- MySQL / MariaDB は、読み取り専用のトランザクション（`START TRANSACTION READ ONLY`）の中では DML の EXPLAIN を拒む（ERROR 1792）。PostgreSQL は `BEGIN READ ONLY` の中でも EXPLAIN できる（ANALYZE なしは実行しない）
- **実際に走らせて計る（`analyzePlan`）**: MySQL は `EXPLAIN ANALYZE FORMAT=JSON` を形式 2 でしか出さない（形式 1 では ERROR 1235）。8.3 より前は変数が無いので `UNSUPPORTED`。答えは `query_plan` に包まれず、一番上の段そのもの。`max_execution_time` で止められても**エラーにならず**、途中までの計画（届かなかった段は `actual_*` が null、一番上は 0 行）を返し、警告 1317 だけが残るので、`SHOW WARNINGS` で見てエラーにする。MariaDB は `ANALYZE FORMAT=JSON`（`r_rows` は 1 回あたり、`r_loops`、表の時間は `r_table_time_ms` + `r_other_time_ms`）で、`max_statement_time` で止まるとエラーになる。PostgreSQL は `EXPLAIN (ANALYZE, FORMAT JSON)`（`Actual Rows` と `Actual Total Time` は 1 回あたりの平均）。書き込みは取り消してもシーケンスやトリガーの副作用・ロックが残るので、`measurableStatement` が読むだけの文（`isPlainRead`: INTO・FOR UPDATE / SHARE も拒む）に限る。MySQL の `EXPLAIN ANALYZE` は `INTO OUTFILE` を書かないが、念のため拒む。`isPlainRead` はコメントを読み飛ばすので、MySQL / MariaDB で実行されるコメント（`/*! … */`・`/*M! … */`）とヒント（`/*+ … */`。`MAX_EXECUTION_TIME(0)` で時間の上限を外せる）は、文字列の中に見えるだけでも拒む。読むだけの文でもセッションに残るもの（`GET_LOCK`、ユーザー変数、PostgreSQL のセッションの advisory lock）は取り消しで消えないので、計ったあとは必ず `reset()` して `forgetSessionState` する（`explain_json_format_version` もこれで戻る）。MySQL の `max_execution_time` は SELECT にだけ効く（`TABLE` は SELECT と同じ扱いの想定で、確かめていない）
- MySQL 9 は主キーで 1 行を引く文を計画の段階で読み終え、計画に表が出ない（`Rows fetched before execution`）。試験の文は全件か範囲を読むものにする
- **CI に無い版（MySQL 9 など）は、使い捨てのコンテナで conformance を回せる**: `docker run -d -p 127.0.0.1:13399:3306 -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=tsmyadmin_test -e MYSQL_USER=tsmyadmin -e MYSQL_PASSWORD=tsmyadmin mysql:9` → `docker/fixtures/mysql/01-schema.sql` を `tsmyadmin_test` に流す（ファイルに `USE` が無いので、データベース名を付けて流す）→ `TEST_MYSQL_URL=mysql://tsmyadmin:tsmyadmin@127.0.0.1:13399/tsmyadmin_test INTEGRATION=1 bunx vitest run packages/adapter/src/test/mysql.integration.test.ts -t <describe>`。終わったらコンテナを消す

## 試験の書き方

- 実際の DB が 1 通りにしか答えない分岐（拡張が無い、権限が無い、古い綴り、MariaDB の差）は、`test/scripted-conn.ts` の台本つきの接続で、サーバーの答えを書いて押さえる（`scripted([[/正規表現/, rows(...)]])`）。conformance は、両方言で同じ契約を確かめる場所で、エラー経路の網羅の場所ではない
- **conformance と API 統合の試験は、同じ MySQL / PostgreSQL サーバーに並行して書く。** サーバー全体の状態（`general_log`・`slow_log`・グローバル変数）を読む試験は、ほかの試験の行が混ざるので、「空である」ではなく、自分の目印（`scratch` の名前）を含む行だけを見る
- **サーバーの統計を読むメソッド（`tableUsage` など）は、「数がある」ことの前に「数えている」ことを確かめる**。MySQL は performance_schema が有効でも、計測（`setup_instruments`）が切られていれば全部 0 になり、「使われていない」と読めてしまうので `unsupported` にする。カタログに無い行（InnoDB の隠れた `GEN_CLUST_INDEX`、消えたばかりの索引）は、NULL を「一意でない」と読む。PostgreSQL の統計は再起動をまたいで残るので、起動時刻を「数え始め」にしない（消したことがなければ null）。付けたしの値（数え始め）が読めないことで、本体（件数）を失敗にしない
- **列ごとの集計を 1 文にまとめるときは、1 列の失敗が全体を落とす**ことを前提にする（`columnProfile`）。`COUNT(DISTINCT …)` などを掛ける型は、知っている型の**許可リスト**で選ぶ（PostgreSQL の `format_type` はドメイン・複合型・列挙型を利用者の名前で返すので、拒否リストでは取りこぼす）。それでも失敗したら、値を数えない形で数え直す。ただし数え直すのは値が原因の失敗だけで、時間切れ・ロック待ち・権限・接続切れでは最初のエラーをそのまま投げる（同じだけ待って同じように失敗する）
- **MySQL は `LIMIT` つきの派生表を実体化する**。標本を派生表で取るときは、比べない列は `CASE WHEN c IS NULL …` で NULL かどうかだけ、長い文字列は `LEFT(c, n)` だけを入れる（BLOB や文書を一時表に写さない）。近似になる値（先頭で比べた数）は、応答に印（`prefix`）を付けて画面で近似と言わせる
- 生成する SQL は、単体試験で**文の全体**を 1 つは確かめる（部分一致の正規表現だけだと、変異試験で文字列の書き換えが生き残る）
- conformance で特定の索引を探すときは、「ほかの索引でないもの」ではなく名前で（MySQL は `PRIMARY`、PostgreSQL は `<表>_pkey`）
- 試験が間違いに気づくかは、カバレッジでは分からない。重要なファイルを触ったら `bun run mutation -- --mutate <ファイル>` で、生き残った変異を見る（結果が変わらない書き換え＝同値の変異は、無理に殺さない）
