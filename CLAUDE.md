# tsmyadmin

MySQL / PostgreSQL 両対応の、モダン TypeScript 製の Web DB 管理ツール（画面構成は phpMyAdmin に倣う）。

**はじめて読む人へ**: 起動は README の「すぐ使う（開発環境）」、全体の見取り図は [docs/architecture.md](docs/architecture.md) の「最初に読む 5 つ」から。このファイルは、規則と数字の一覧です（順に読むものではありません）。

## 構成

- **モノレポ (Bun workspaces)**: `apps/api`（Hono on Bun, :3100）/ `apps/web`（Vite + React 19 + TanStack, :5175）/ `packages/shared`（Zod DTO）/ `packages/adapter`（DB 抽象層）
- **DB 抽象**: `DatabaseAdapter` を `mysql2` / `pg` の上に薄く実装。ORM 不使用（Prisma は不採用）。閲覧・CRUD・SQL 実行・DDL・エクスポート（`showCreateTable`/`iterateRows`/`exporter`）・インポート（`insertRows`）・アカウント（`listUsers`/`showGrants`/`canManageAccount`/`users` ビルダー）・サーバー情報（`serverInfo`/`listVariables`/`listStatus`/`listProcesses`/`killProcess`/`serverCatalog`/`replicationInfo`/`lockWaits`）を両方言で同じ契約に揃える
- **画面構成**: phpMyAdmin と同じ 3 階層（サーバー: DB 一覧/SQL/ステータス/変数/プロセス/ユーザー、DB: 構造/SQL/エクスポート/インポート/権限/ルーチン/トリガー/イベント、テーブル: 表示/構造/SQL/検索/挿入/エクスポート/インポート/トリガー/操作）
- **型の流れ**: `packages/shared` の Zod → API (`@hono/zod-validator`) → web (`hc<AppType>`)
- **テスト DB**: `docker compose`（MySQL `13306` / PostgreSQL `15433`、fixtures 自動投入）
- **開発での使い方（売りの機能）**: `docker-compose.dev.yml` 1 つで、手元の Docker の MySQL / PostgreSQL コンテナを自動検出してログイン画面に出す（`TSMYADMIN_DOCKER_DISCOVERY=1`、`apps/api/src/lib/docker-discovery.ts`。読むのは GET だけ、`NODE_ENV=production` では拒否）。コンテナの資格情報を使う 1 クリック ログインは、`TSMYADMIN_DOCKER_LOGIN=1` を明示したときだけ（既定はパスワードを読まない）。くわしくは [docs/dev-environment.md](docs/dev-environment.md)
- **本番運用**: 設定は `apps/api/src/config.ts` で起動時検証（環境変数の一覧は `docs/deployment.md` が唯一の正）。接続先 allowlist・ログイン レート制限・CSP・リクエスト ID 付き構造化ログ・監査ログ（`withAudit`）・`/healthz` `/readyz`・暗号化 SQLite セッションストア（`SESSION_STORE=sqlite`）
- **品質**: Vitest / Playwright / Biome / knip / madge / jscpd / type-coverage + 自前検査（`bun run check:quality` にまとめてある。中身は `package.json`）。**アクセシビリティ**は 3 層（Biome の a11y ルール = 警告 0、`check:contrast`、E2E の axe とレイアウト検査）で、検査の中身と、画面を足したときにやることは [.claude/rules/web.md](.claude/rules/web.md) の「画面を足すとき」。初期 JS は brotli 合計 140 kB の予算（`bun run size`）

## 開発コマンド

```bash
bun run db:up             # テスト DB 起動（初回は fixtures 投入）
bun run db:reset          # ボリューム削除して再作成
bun run dev               # api + web 同時起動
bun run check             # 型 + lint + ユニット/API/Web テスト + type-coverage（日常ゲート）
bun run check:static      # check + check:quality（knip・循環・重複・アーキテクチャ・SQL 安全・文書・コントラスト・ファイル長・関数の複雑さ・方言の分岐 ほか。中身は package.json の check:quality）。pre-push で実行、DB 不要
bun run check:all         # check:static + 両 DB の統合テスト
bun run test              # DB 不要のテスト
bun run test:integration  # 両 DB の adapter conformance + API 統合（compose 必須）
bun run check:coverage    # サーバー側のカバレッジの下限（単体 + 両 DB を測り、基準線と比べる。compose 必須。CI の integration ジョブで回る）
bun run mutation          # 変異試験（Stryker。重要なファイルだけ。試験が「間違いに気づくか」を見る。CI には入れない。数十分）
bun run test:e2e          # Playwright
bun run test:e2e:coverage # Playwright（Chromium）で、Web のコードのどこまで実行されるかを測る（約 7 分。画面ごとの割合と、一度も実行されないファイル）
bun run load-test         # phpMyAdmin と同じ条件で負荷をかけて比べる（Docker、空きメモリ約 4 GB、約 25 分。`-- cells-12 --rounds=1` で 1 場面だけ）
bun run lighthouse        # Lighthouse CI（警告のみ、要 Chrome）
```

## 試験と基準線の扱い

- **カバレッジの下限は 2 つ**（`bun run check:coverage`）: 文と分岐。ファイルごとに、基準線から 10 ポイントを超えて下がる、または新しいファイルが文 60%・分岐 50% を下回ると落ちる。カバレッジは「実行された」ことしか示さないので、試験が間違いに気づくかは `bun run mutation` で見る（点数は見て判断する。CI には入れない）
- **基準線の数字（`coverage-baseline.json`・`dialect-leaks-baseline.json`・`file-size-baseline.json`・`complexity-baseline.json`・CLAUDE.md の件数）の競合は、手で直さず、再生成する**: `bun run docs:validate --fix`、`node scripts/check-coverage.mjs --update`、`node scripts/check-dialect-leaks.mjs --update-baseline`、`node scripts/check-complexity.mjs --update-baseline`。基準線は一方向にだけ動く（カバレッジは上がるだけ、分岐・ファイル長・複雑さは下がるだけ）
- **挙動を変えないリファクタリングは、旧実装との差分検査で確かめる**: 旧ファイルをコピーして、新旧を同じ入力で呼ぶ一時的なテストを書き、全メソッド × 多くの入力で比べる。違いが出たら、呼ばれない経路かどうかを確かめてから進める（終わったら一時ファイルを消す）

## ブランチと PR

- **ブランチは `git fetch` してから `origin/main` で切る**（`git switch -c <名前> origin/main`）。手元の `main` は、会話の始めの状態や前の作業のままで、origin より大きく遅れていることがある。古い `main` から切ると、PR が競合して CI が動かず、あとで取り込み直しになる
- **土台の PR に積む**ときは、積んだ PR の base を土台のブランチにする。土台がマージされたら、base を `main` に付け替え、`origin/main` を取り込む。`CHANGELOG.md`・画面の文言・`audit.ts` の一覧・`a11y.spec.ts` のように**同じ場所に両方が足した**競合は、両方を残す。そのとき、2 つの塊が閉じかっこ（`},` や `})`）を共有していないかを見る（片方が欠けて構文エラーになる）。英訳の文書は main 側を採ってから、自分の訳を足し直して `bun run docs:sync`

## 現在の規模（`scripts/validate-docs.mjs` が同期）

- ユニット/API/Web テスト定義: <!-- stat:unit-tests -->3703<!-- /stat --> 件
- Adapter conformance: <!-- stat:conformance -->239<!-- /stat --> 件 × 2 方言
- E2E: <!-- stat:e2e -->262<!-- /stat --> 件
- API ルート: <!-- stat:routes -->104<!-- /stat -->

## 設計ドキュメント

- [docs/dev-environment.md](docs/dev-environment.md) — 開発環境向けに足した機能（実行された文・スナップショット・ワンクリック ログイン・診断）と、見送った判断（MCP など）、次の候補、既知の限界
- [docs/architecture.md](docs/architecture.md) — 設計の全体像（Mermaid 図）。パッケージ依存の向き、アダプター層の契約、セッションと接続プール、行の閲覧 / SQL 実行 / DDL の流れ、エクスポート・インポート、品質ゲート、逆引き表

## 詳細ルール（path-scoped）

- [.claude/rules/adapter.md](.claude/rules/adapter.md) — `packages/adapter/**`
- [.claude/rules/api-routes.md](.claude/rules/api-routes.md) — `apps/api/src/**`
- [.claude/rules/config.md](.claude/rules/config.md) — `apps/api/src/config.ts`・`.env.example`・`docs/deployment.md`・`docs/hosting.md`（環境変数、置き場所）
- [.claude/rules/docs.md](.claude/rules/docs.md) — `docs/**`・`README*.md`（日英の訳、数字の同期）
- [.claude/rules/e2e.md](.claude/rules/e2e.md) — `e2e/**`・`playwright.config.ts`
- [.claude/rules/fixtures.md](.claude/rules/fixtures.md) — `docker/**`
- [.claude/rules/web.md](.claude/rules/web.md) — `apps/web/**`
- [.claude/rules/skill-scoping.md](.claude/rules/skill-scoping.md) — `.claude/{skills,agents}/**`

## Compact Instructions

IMPORTANT: コンテキスト圧縮後も以下を必ず守ること。

**守る規則**（機械では止められないもの）:

- **YOU MUST** 識別子は `quoteIdent`/`quoteTable`、値はプレースホルダ（`Params`）。SQL を文字列補間で組み立てない（`bun run check:sql-safety` が fail する）
- **YOU MUST** ログにパスワード・行の値・SQL 全文を出さない（イベント名 + 識別子 + 要約のみ）
- **YOU MUST** DDL は `/ddl/preview` → ユーザー確認 → `/sql` 実行、アカウント操作は `/users/preview`（パスワードはマスク）→ `/users/execute`。プレビューなしで実行する UI を作らない（`usePreviewFlow` + `PreviewDialog` を使う）
- **YOU MUST** API の入出力は先に `packages/shared` の Zod スキーマを定義し、web は `hc<AppType>` 経由でのみ呼ぶ（例外: ダウンロード等ブラウザのナビゲーションで開く GET は URL ビルダー経由の `<a href>` 可）
- **YOU MUST** 利用者に見える変更（機能・挙動・文言・対応バージョン）は `CHANGELOG.md` の `[Unreleased]` に追記する

**検査が止めるもの**（違反は `bun run check:static` が fail する。直し方は出力に出るので、ここでは繰り返さない）: `mysql2` / `pg` の import が `packages/adapter/src/**` の外にあること（`check:arch`）、1 ファイル 800 行（`check:file-size`。既存の大きなファイルは基準線で「増やさない」。基準線は下がるだけで、足すには、分けられない理由を書いて手で足す）、関数が複雑になること（`check:complexity`。上限 15。既存の複雑な関数は基準線で「増やさない」。ファイルの間で移したら `--update-baseline`）、日英の訳のずれ（`docs:i18n`）、アダプターの外で DB の種類を尋ねる場所が増えること（`check:dialect-leaks`）、入力しだいで極端に遅くなる正規表現（`check:regex`）、アダプターのメソッドに conformance の試験が無いこと（`spec-consistency`）、統合テストを `*.integration.test.ts` と名付けないこと（DB なしの `bun run test` で落ちる）

**触るパスごとの規則**は、そのパスを触ると読み込まれる。更新場所の一覧（アダプターのメソッド・`DdlOp`・環境変数・置き場所・日英の文書・フィクスチャ・UI 文字列・E2E の流儀）はそちらにある。上の「詳細ルール」を見る。
