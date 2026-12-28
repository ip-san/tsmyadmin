# Cloudflare へのデプロイ

*English: [docs/en/cloudflare.md](en/cloudflare.md)*

Cloudflare Containers で動かします。設定はリポジトリに入っているので、書き写すものはありません。

`bun run cf:check` は Cloudflare のアカウントなしで、今すぐ実行できます（Docker が起動している必要があります）。`bun run cf:deploy` は下の手順 1・2 を済ませてからです。

```bash
bun run cf:check     # 設定・worker・イメージがビルドできるか（アカウント不要、要 Docker）
bun run cf:deploy    # デプロイ（手順 1・2 のあと）
```

## まず把握すること

| | |
|---|---|
| **使うもの** | Cloudflare Containers（Workers Paid プラン、$5/月〜） |
| **別途必要（任意）** | 外部の Redis。無くても動きますが、ログインと保存済みクエリが休止のたびに消えます |
| **使えない** | Workers 単体、Pages |

**Workers 単体では動きません。** `node:sqlite`（セッションストア）、`mysql2` / `pg` の接続プール、`ioredis` を使っていて、いずれも Workers ランタイムにありません。Pages は静的配信だけなので API を置けません。**Containers なら同梱の `Dockerfile` がそのまま動きます。**

**Redis が要るのはディスクが消えるからです。** Containers のディスクは ephemeral で、インスタンスが眠るたび（再デプロイも同じ）に初期状態に戻ります。`REDIS_URL` を登録しない場合、セッションは `SESSION_STORE=sqlite` でコンテナ内のファイルに入るため、そのたびに**全員ログアウトし、保存済みクエリと個人設定も消えます**。試用や少人数の利用ならこれで足ります。残したいなら、マネージドの Redis（TLS 付き、`rediss://`）を用意して `REDIS_URL` を登録してください。worker が `SESSION_STORE=redis` に切り替えます。

## 手順

### 1. 準備

先に用意するものです（2 は任意）。

1. **Workers Paid プラン**（$5/月〜）を Cloudflare ダッシュボードで有効にする。無料プランのままだと `bun run cf:deploy` が失敗します
2. **（任意）Redis を 1 つ用意する**（マネージドの TLS 付きが手軽です）。無ければ SQLite で動きます。接続 URL は次の手順で使います

```bash
bunx wrangler login
```

`wrangler` と `@cloudflare/containers` は開発依存として入っています。設定は次の 2 つで、中身を変える必要は普通ありません。

- `wrangler.jsonc`（ルート）— コンテナのクラス、`./Dockerfile`、`max_instances`
- `deploy/cloudflare/worker.ts` — 転送先ポート、`sleepAfter`、`SESSION_STORE`（`REDIS_URL` があれば `redis`、無ければ `sqlite`）、`TRUST_PROXY=cloudflare`

> 転送先ポートは `Dockerfile` の `EXPOSE` と一致している必要があります。ずれると `bun run check:static` が落ちます。

### 2. 秘密情報を登録する

```bash
bunx wrangler secret put SESSION_SECRET            # openssl rand -hex 32
bunx wrangler secret put REDIS_URL                 # rediss://…（任意。無ければ SQLite）
bunx wrangler secret put TSMYADMIN_ALLOWED_HOSTS   # db.example.com:5432
```

接続先プリセットを使うなら `TSMYADMIN_SERVERS` も同様に登録します（変数の一覧は [deployment.md](deployment.md)）。

> `wrangler secret put` で登録した値が届くのは **Worker** までです。コンテナに渡るのは `deploy/cloudflare/worker.ts` の `envVars` に書いた値だけです。
>
> 上の 3 つ（と `TSMYADMIN_SERVERS`、`TSMYADMIN_DB_TLS_HOSTS`・`TSMYADMIN_DB_TLS_CA`・`TSMYADMIN_MYSQL_KEY_RETRIEVAL`。CA は PEM の中身をそのまま登録します）は既に書いてあるので、ここで何かする必要はありません。**この先べつの変数を足すときは、同じ一覧にも追記してください。** 必須の変数（上の 3 つ）を渡し忘れても **`bun run cf:deploy` は成功します**。失敗するのは最初のリクエストで、`bunx wrangler tail` に「`SESSION_SECRET` is not set」のように出ます。**それ以外の変数は、`envVars` に無いと黙って無視され、組み込みの既定値のままになります** — `wrangler secret put SESSION_TTL_MINUTES` だけしてもエラーは出ず、セッションは 30 分のままです。

### 3. 確かめてからデプロイする

```bash
bun run cf:check
bun run cf:deploy
```

初回はイメージのビルドと push に時間がかかります。

### 4. 動いているか確認する

**最初のデプロイでは、以下の 3 つを必ず確認してください。** どれも Cloudflare 上でしか確かめられない前提で、外れると静かに壊れます。

| 確認すること | 見かた | 外れていた場合 |
|---|---|---|
| DB / Redis へ TCP が出られる | `/readyz` が 200（Redis を使っているときは Redis に届いている）、かつログインできる（DB に届いている） | Containers 案が成立しません。DB 側に Cloudflare のプライベートネットワーク接続（`cloudflared`）を用意すれば届きますが、この手順書では扱いません。確実なのは下の「別案: 前だけ Cloudflare にする」です |
| クライアント IP が届いている | `event: http` のログの `ip` が利用者ごとに違う | 全員が同じレート制限の枠に入り、総当たり対策が効きません。まず起動ログで `TRUST_PROXY=cloudflare` がコンテナまで渡っているか確認し、渡っていて値が同じままなら下の「別案: 前だけ Cloudflare にする」に切り替えてください |
| 停止時に猶予がある | エクスポート中に `bun run cf:deploy` で再デプロイし、`SHUTDOWN_TIMEOUT_SECONDS`（既定 30 秒）以内に終わるエクスポートが完了する | 実行中のエクスポート / インポートが即座に切られます |

> **猶予より長い処理は既定では切られます。** 伸ばすなら `SHUTDOWN_TIMEOUT_SECONDS`（最大 600）を設定し、**`deploy/cloudflare/worker.ts` の `envVars` にも追記してください**（手順 2 と同じ理由です）。

> **確認済み（すべてローカル）**: `bun run cf:check`、`docker build --platform linux/amd64`、および本番イメージを Cloudflare と同じ環境変数（`SESSION_STORE=redis` + `TRUST_PROXY=cloudflare` + シークレット。`REDIS_URL` なしの `sqlite` 側はローカルで起動して確かめていません）で起動して MySQL にログインし、セッションが Redis に入り、`CF-Connecting-IP` を自分で付けたときにログの `ip` がその値になること。
>
> **未確認**: Cloudflare アカウント上での実行。上の表の 3 行はすべて未確認です。2 行目について確認済みなのは「ヘッダーがあれば正しく読める」ことだけで、**Cloudflare が実際に利用者ごとの値を付けてくれるかは別の話**なので、デプロイ後に必ず確かめてください。

### 5. 到達できる範囲を絞る

デプロイすると `*.workers.dev` で**誰でもアクセスできる状態**になります。[security.md](security.md) は「インターネットに直接公開する用途は想定していない」としています。ログイン画面が出るだけの状態で放置しないでください。

[Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) を前に置き、社内の ID で認証してから tsmyadmin に届くようにするのが素直です（この組み合わせは未確認です）。

## 制約

| 項目 | Containers での挙動 |
|---|---|
| ディスク | ephemeral。`SESSION_DB_PATH` は意味を持ちません |
| 起動と休止 | `sleepAfter`（同梱の設定は 30 分）アイドルで停止し、次のアクセスで起動します。**起動直後の最初のリクエストは遅くなります** |
| 接続プール | 休止のたびに失われます。次のアクセスで張り直されるので再ログインは不要ですが、DB 側の接続数は上下します |
| ログインのレート制限 | `TRUST_PROXY=cloudflare` が効いていれば利用者ごとに数えます。効いていないと全員で 1 枠です |
| 長い処理 | エクスポートやインポートが `sleepAfter` に達しないよう、既定の 10 分より長くしてあります |
| インポートの大きさ | 変わりません。tsmyadmin 自身の上限 64 MB が先に効き、[Worker のリクエストボディ上限](https://developers.cloudflare.com/workers/platform/limits/)（最小でも 100 MB）には届きません。64 MB は設定では変えられない固定値なので、それを超えるダンプはどの構成でも DB に直接流し込んでください |
| アーキテクチャ | `linux/amd64` のみ。Apple Silicon で手元ビルドするときは `docker build --platform linux/amd64` |
| メモリ / CPU | `wrangler.jsonc` の `instance_type`。同梱は `basic`（1 GiB / 0.25 vCPU）です。**指定しないと `lite`（256 MiB）になり、大きなインポートでコンテナが落ちます** |
| ログ | `wrangler.jsonc` の `observability` を有効にしてあります。無効のままだと `wrangler tail` にも Workers Logs にも何も出ません |
| 料金 | Workers Paid に加えて、稼働 10 ミリ秒単位 + CPU 時間 + 下り転送。`instance_type` を上げるとその分増えます |

### インスタンスを増やすには

同梱の worker は `getByName('default')` で名前を固定しているため、立つのは 1 つだけです。増やすなら**同じ利用者が必ず同じ名前に振られる**キー（セッション Cookie の値など）を使い、あわせて `wrangler.jsonc` の `max_instances`（同梱の設定は `1`）を上げてください。worker の名前だけ変えても、立つのは 1 つのままです。ばらけさせると、[deployment.md](deployment.md) の「複数レプリカ」で挙げた共有されないもの — 実行中クエリのキャンセル、ログインのレート制限、接続プール — がそのまま問題になります。

必要かどうかは利用者数ではなく同時実行数で決まります。管理ツールは大半の時間が待ちなので、数人で使うなら 1 つで足ります。

## 別案: 前だけ Cloudflare にする

DB が閉じたネットワークにある場合や、常駐プロセスのまま運用したい場合は、**アプリは今の場所で動かし、Cloudflare は入口だけ**にするほうが単純です。

- [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) — 公開 IP なしで外から tsmyadmin に到達できるようにする（手順 4 に出てくる `cloudflared` と同じ製品ですが向きが逆で、ここで作るのは **利用者 → tsmyadmin** の経路です）
- [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/) — 社内の ID で認証してから tsmyadmin に届かせる（[security.md](security.md) が求めている「到達性をネットワークで絞る」の具体形です）

この場合、ディスクが保つので `SESSION_STORE=sqlite` のままで構いません。
