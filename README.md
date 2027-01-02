# Radiosonde

The right spans, automatically.

Node.js / TypeScript アプリケーションを解析し、観測する価値のある関数を選んで OpenTelemetry の Span を追加し、実際に Span が出ることまで確かめる CLI です。

```
POST /orders 74.64ms
└─ OrderService.placeOrder 31.57ms
   ├─ OrderService.reserveInventory 6.32ms
   │  └─ InventoryRepository.decrement ×2 6.1ms
   ├─ FakePaymentGateway.charge 20.54ms
   └─ OrderRepository.save 4.09ms
```

## セットアップ

初めて入れるときに、上から順に 1 回だけ行います。

1. [インストールする](#1-インストールする)
2. [最初の計画を作る](#2-最初の計画を作る)
3. [コードに反映して、確かめる](#3-コードに反映して確かめる)
4. [Span の送り先を用意する](#4-span-の送り先を用意する)
5. [Claude Code の skill を入れる](#5-claude-code-の-skill-を入れる)（任意）
6. [CI で抜けを探す](#6-ci-で抜けを探す)（任意）

### 1. インストールする

Node.js 20.6 以上が要ります。npm には未公開なので、GitHub から入れます。

```sh
npm install -D github:todokr/radiosonde
npm install @opentelemetry/api        # 計装したコードが使う唯一の依存
```

#### pnpm を使う場合

pnpm は、GitHub から入れるパッケージのビルドを既定で止めます。pnpm 11 以降では、コミットを指定して許可します。モノレポでは、計装するパッケージのディレクトリで実行してください。

```sh
SHA=$(git ls-remote https://github.com/todokr/radiosonde.git HEAD | cut -f1)
pnpm add -D --allow-build="radiosonde@https://codeload.github.com/todokr/radiosonde/tar.gz/$SHA" \
  "github:todokr/radiosonde#$SHA"
pnpm add @opentelemetry/api

pnpm exec radiosonde analyze          # 以降は npx を pnpm exec に読み替える
```

許可は `pnpm-workspace.yaml` の `allowBuilds` に書き込まれるので、コミットしておけば CI でも入ります。Radiosonde を更新するときは、同じコマンドをもう一度実行し、`allowBuilds` に残った古い行を消します。

pnpm 10 では、`pnpm add -D --allow-build=radiosonde github:todokr/radiosonde` で入ります。

### 2. 最初の計画を作る

```sh
npx radiosonde analyze                # 関数と呼び出し関係を調べる
npx radiosonde plan                   # Span を付ける関数を LLM が選ぶ → radiosonde.plan.yaml
```

`plan` は、既定では `ANTHROPIC_API_KEY` で Anthropic API を使います。サインイン済みの Claude Code に選ばせるなら `--provider claude-cli`、コードをどこにも送らないなら `--provider static` を付けます（[違い](#plan-誰が選ぶか)）。

`radiosonde.plan.yaml` を読み、合わない判断があれば `spans` と `excluded` の間で項目を移します。

### 3. コードに反映して、確かめる

`verify` が実行するコマンドを、`radiosonde.config.json` に書きます。計装した関数を通るもの（E2E テストなど）を選んでください。`auto` も同じ設定を使います。

```json
{
  "verify": {
    "start": "npm start",
    "readyUrl": "http://localhost:3000/health",
    "command": "npm run test:e2e"
  }
}
```

サーバーを別に起動しなくてよいコマンドなら、`command` だけを書きます。

```sh
npx radiosonde apply                  # Diff を見せて、確認してから書き換える
npx radiosonde verify                 # 実行して、Span が出ることを確かめる
```

ソースの変更と一緒に、`radiosonde.plan.yaml` と `radiosonde.config.json` もコミットします。作業用の `.radiosonde/` は、自動で Git の対象から外れます。

### 4. Span の送り先を用意する

Radiosonde が足すのは、Span を作るコードだけです。**アプリケーションで OpenTelemetry SDK を起動していないと、Span はどこにも届きません。** `verify` は自前の記録用の SDK を使うので、SDK がなくても成功します。

すでに SDK を起動しているなら、この手順は要りません。なければ、次の例から始められます。例のパッケージの今の版には、Node.js 22.15 以上が要ります。

```sh
npm install @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node @opentelemetry/instrumentation
```

`telemetry.mjs`:

```js
import { register } from "node:module";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { NodeSDK } from "@opentelemetry/sdk-node";

// ES Modules のアプリケーションだけに要る。CommonJS なら、次の行と 1 行目の import を消す
register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

const sdk = new NodeSDK({ instrumentations: [getNodeAutoInstrumentations()] });
sdk.start();
// 終了する前に、残っている Span を送る
process.once("SIGTERM", () => void sdk.shutdown().finally(() => process.exit(0)));
```

アプリケーションより先に読み込みます。まず画面に出して、Radiosonde が付けた名前の Span があることを確かめます。

```sh
OTEL_SERVICE_NAME=my-app OTEL_TRACES_EXPORTER=console node --import ./telemetry.mjs dist/main.js
```

出たら、OTLP を受け取れる送り先（OpenTelemetry Collector など）を指定します。

```sh
OTEL_SERVICE_NAME=my-app OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 node --import ./telemetry.mjs dist/main.js
```

HTTP や DB のライブラリの Span も一緒に記録され、Radiosonde の Span はその間に入ります。

### 5. Claude Code の skill を入れる

機能を実装したあとの計装の更新を、Claude Code に任せられます。関数の判断も Claude Code が行うので、API キーは要りません。手順は skill にしてあるので、プロジェクトにコピーしてコミットします。

```sh
mkdir -p .claude/skills
cp -r node_modules/radiosonde/skills/radiosonde .claude/skills/
```

Claude Code が自分で使うように、`CLAUDE.md` にも 1 行書いておきます。

```md
サーバー側の機能を実装したら、最後に radiosonde の skill で計装を更新する。
```

### 6. CI で抜けを探す

計装の更新を忘れても気付けるように、[`check`](#check-観測の抜けを探す) を実行します。LLM は使わず、コードも送りません。

```yaml
- run: npm ci          # 型情報がないと、呼び出し関係を正しく調べられない
- run: npx radiosonde check
```

既定では、見つかっても CI は失敗しません。

## 使い方

セットアップのあと、普段使うのは `auto` です。機能を実装したあとに実行します。Claude Code では `/radiosonde` で呼び出せます。

```sh
npx radiosonde auto                   # 新しい関数の判断から apply、verify まで続けて行う
```

個別に実行するコマンド:

```sh
npx radiosonde plan --new             # 計画にない新しい関数だけを判断して、計画に足す
npx radiosonde apply                  # 計画を直したあと、ソースを合わせる
npx radiosonde verify                 # 実行して、Span が出ることを確かめる
npx radiosonde check                  # コードが変わって生じた観測の抜けを探す
npx radiosonde accept                 # check の指摘を、Span を増やさずに片付ける
npx radiosonde tune                   # 記録した Trace から、計画の直し方を提案する
npx radiosonde untested --usage traces.json  # 実際には通るのに、テストでは通っていない関数を探す
npx radiosonde report                 # 計装の状況と、計画からのずれ
npx radiosonde rollback               # 元に戻す
```

### 共通の注意

どのコマンドも `--json` で機械可読な出力になります。端末以外から実行するときは `auto` と `plan` と `apply` と `rollback` に `--yes` が必要です。

### plan: 誰が選ぶか

| `--provider` | 内容 |
|---|---|
| `anthropic`（既定） | Anthropic API。`ANTHROPIC_API_KEY` を使う |
| `claude-cli` | サインイン済みの Claude Code を使う |
| `static` | LLM を使わず、名前と構造の規則だけで選ぶ。コードは送信しない |

AI エージェントが自分で判断することもできます。`plan --dry-run --json` が指示・入力・回答の JSON Schema を出すので、その形式の回答を `plan --answers <file>` に渡します。

LLM にコードを送る前に、送る量と送り先を示して確認します。`--dry-run` で送る内容をそのまま見られます。認証情報らしい値は伏せますが、検出は完全ではありません。同じ入力への回答はキャッシュされます。

`radiosonde.plan.yaml` は手で直してコミットするファイルです。`spans` と `excluded` の間で項目を移せば判断を変えられます。`locked: true` を付けた項目は再生成しても残ります。

Span 名の既定値は、メソッドなら `OrderService.placeOrder`、モジュールの関数なら `orders.repo.find` のようにファイルの場所を付けた形です。計装する関数を増やしても減らしても、ほかの関数の名前は変わりません。再生成でも、前の計画にある名前を引き継ぎます。名前を付け直したいときは、計画の `name` を直すか、計画を消してから `plan` を実行します。

#### plan --new: 新しい関数だけを足す

機能を実装したあとは、`plan` をやり直す代わりに `plan --new` を使います。適用と確認まで続けて行うなら、[`auto`](#auto-実装後の計装を-1-回で済ませる) を使います。`plan` は `locked` でない関数をすべて選び直しますが、`plan --new` は計画の `spans` にも `excluded` にもない関数だけを判断します。

```sh
npx radiosonde plan --new             # 新しい関数を判断して、計画に足す
npx radiosonde apply
```

- すでにある項目は、手で直したものもコメントも含めて変わりません。そのため `--force` も要りません。
- LLM にソースを送るのは、新しい関数だけです。その周りの判断済みの関数は、名前、呼び出し関係、Span の有無だけを伝えます。
- 付けないと判断した関数も `excluded` に入るので、次からは判断しません。
- 改名や移動をしたらしい計装対象の関数は、新しい関数として扱わずに知らせます。`radiosonde accept` で付け替えてください。
- すでにある判断は見直しません。大きく変わった関数は `check` の `changed` で分かります。全体を選び直したいときは `plan` を使います。

### auto: 実装後の計装を 1 回で済ませる

計画を作って適用したプロジェクトで、機能を実装したあとに実行します。

```sh
npx radiosonde auto
```

1. 改名や移動をした関数の項目を付け替え、なくなった関数の項目を計画から消します。
2. 計画にない関数だけを判断して、計画に足します（`plan --new` と同じ）。
3. ソースを計画に合わせます（`apply` と同じ）。
4. アプリケーションを実行し、Span が出ることを確かめます（`verify` と同じ）。
5. 測定の結果、不要と分かった Span を外し、もう一度実行して確かめます。条件は `tune` の「外す」と同じです。

```
New spans (3)
  + OrderRepository.cancel  4×, median 1.61ms
    Persistence boundary
  + OrderService.cancelOrder  4×, median 27.11ms
    Cancels an order and refunds it
  + FakePaymentGateway.refund  4×, median 25.29ms
    Payment provider boundary

Spans removed after measuring (1)
  - OrderController.cancelOrder
    Measured: covers the same time as OrderService.cancelOrder: only 0.36ms of 27ms is its own, median of 4 calls
```

最後に差分と理由を示し、変更を残すかを尋ねます。断るか、途中で失敗するか中断すると、ソースも計画も実行前の状態に戻します。することがなければ、アプリケーションも実行せずに終わります。

- **実行するコマンドは、設定の `verify` か `--command` で渡します。** どちらもなければソースとヘルパーだけを確かめ、Span は外しません。
- **外すかどうかは、3 回以上呼ばれた関数だけで判定します。** 新しい機能を数回通るコマンドにしてください。実行で通らなかった関数は、そう表示します。
- **前からある Span も、不要と分かれば外します。** 残したい項目には `locked: true` を付けてください。
- Span を足す提案は推測を含むので、知らせるだけです。大きく変わった関数も知らせるだけで、判断は見直しません。
- `--yes` を付けると、LLM への送信も、変更を残すことも、確認せずに進めます。

#### Claude Code から使う

[skill を入れる](#5-claude-code-の-skill-を入れる)と、`/radiosonde` で呼び出せます。実行方法、関数を選ぶ基準、失敗したときの対処、結果の見せ方は [`SKILL.md`](skills/radiosonde/SKILL.md) にあります。プロジェクトに合わせて直してください。Radiosonde を更新したときは、コピーし直します。

### verify: 何を確かめるか

1. **ヘルパー**: プロジェクトに生成した `withSpan` を `InMemorySpanExporter` につなぎ、終了時刻、ERROR、例外の伝播、戻り値、親子関係、並行実行を確かめます。
2. **ソース**: 計画した関数がすべて計装されているかを確かめます。
3. **アプリケーション**: 渡したコマンドを実行し、出た Span の名前、終了、親子関係を確かめます。Trace の例、1 Trace に何度も出る Span、Radiosonde の Span の外で起きた DB や API 呼び出しの割合も表示します。外部のサービスには送りません。

サーバーを起動して操作する場合は `--start` と `--ready` を使います。

```sh
npx radiosonde verify --start "npm start" --ready http://localhost:3000/health --command "npm run scenario"
```

Jest はテストごとに独立したグローバルを使うため、Jest の中で動くコードの Span は記録できません。

### check: 観測の抜けを探す

今のコードと、コミットしてある計画を比べます。静的解析だけで判定するので、LLM は使わず、コードも送りません。同じコードと計画なら結果は毎回同じで、ソースも計画も書き換えません。

| 種類 | 知らせるもの |
|---|---|
| `new` | 計画にない、Span を付ける価値がありそうな関数。`--provider static` と同じ規則で選び、計装済みの関数と同じ時間を測るだけのものは除く |
| `changed` | 計画で選んだときから大きく変わった計装対象の関数。DB や API を新しく使い始めた、トークン数か複雑度が 2 倍以上または半分以下になった、呼び出す関数の過半が入れ替わった、のどれか |
| `lost` | 改名、移動、削除で関数を失った `spans` の項目。移動先が分かれば示す |

```
! New functions that may deserve a span (1)
  OrderRepository.cancel  src/order.repository.ts:27
    Boundary to pg
```

どれも目安なので、既定では見つかっても終了コードは 0 です。CI を失敗させるには、`--strict` を付けるか、設定の `check.failOn` に種類を並べます。CI での書き方は[セットアップ](#6-ci-で抜けを探す)にあります。

`new` は `auto` で片付けるか、`plan --new` で計画に足して `apply` します。Span を増やさずに片付けるなら `radiosonde accept <関数名>` を使います。`new` は `excluded` に入れ、`changed` は今のコードを新しい基準にし、`lost` は移動先に付け替えるか項目を消します。関数名を省くと全部が対象です。計画に書いたコメントは残ります。

`changed` の基準は、計画の `baseline` にあります。`check` より前に作った計画や手で足した項目には `baseline` がないので、一度 `radiosonde accept` を実行してください。

### tune: 実行結果から計画を直す

記録した Trace を計画と比べ、外したほうがよい Span と、足したほうがよい Span を測定値付きで提案します。既定では、最後の `verify` で記録した Span を読みます。

```
Add a span:
  + FakePaymentGateway.charge src/payment.gateway.ts#FakePaymentGateway.charge
    21ms of 23ms in OrderService.placeOrder (median of 9 calls) has no span below it

Remove the span:
  - OrderService.findOrder src/order.service.ts#OrderService.findOrder
    Measured: covers the same time as OrderRepository.findById: only 0.03ms of 1.06ms is its own, median of 6 calls
```

| 提案 | 条件 |
|---|---|
| 足す | 1 回あたり 20ms 以上（`--min-ms` で変更可）、かつ全体の 4 分の 1 以上の時間が、下のどの Span にも入っていない。その Span から呼ばれる関数のうち、時間がかかりそうなものを 3 つまで挙げる |
| 外す | 一瞬で終わり、下に何もなく、失敗もしていない |
| 外す | 1 つの Trace に 20 回を超えて出て、DB や API を呼んでいない |
| 外す | 親子の Span が同じ時間を測っている。コード上も、ほかに計装した関数を呼ばない場合に限る |

計画は勝手に変わりません。`tune --write` で提案をすべて、`tune --write <関数名>` で選んだものだけを計画に移します。そのあと `apply` して記録し直すと、効果を確かめられます。計画に書いたコメントは残ります。

- **3 回以上呼ばれた関数だけを判定します。** 初回は読み込みの時間が混ざるためです。同じ操作を数回繰り返すコマンドで記録してください。
- **足す候補は、静的解析による推測です。** Trace から分かるのは時間の空白までで、どの関数が使ったかは分かりません。足して記録し直すと、範囲を絞れます。計装できる関数が見当たらないときは、提案せずに空白だけを知らせます。
- **並行して負荷をかけた Trace では、ほかのリクエストを待った時間も空白に見えます。**
- `locked: true` の項目は変えません。`tune` が外した関数（理由が `Measured:` で始まる項目）は、足す候補にしません。

`verify` 以外の Trace は、OTLP/JSON のファイルで渡します。OpenTelemetry Collector の file exporter の出力をそのまま読めます。使うのは Span の名前、時刻、親子関係、種類、成否だけで、属性の値は使わず、どこにも送りません。

```sh
npx radiosonde tune --traces traces.json
```

### untested: 実際の利用とテストの差を見つける

実際の利用で記録した Trace と、テストを実行したときの Trace を比べ、テストを足す場所を探します。

```sh
npx radiosonde verify --command "npm test"           # テストで通る関数を記録する
npx radiosonde untested --usage traces.json          # 実際の利用の Trace（OTLP/JSON）と比べる
```

```
The tests run 6 of the 8 functions seen in real use

Used, but not run by the tests (2)
  OrderService.releaseInventory  src/order.service.ts:47
    in 4 traces of 13, from POST /orders
    The tests run OrderService.reserveInventory, OrderService.placeOrder, but not the case that leads here
    InventoryRepository.increment  src/inventory.repository.ts:15
      in 2 traces of 13, from POST /orders

Fails in real use, but never in the tests (2)
  FakePaymentGateway.charge  src/payment.gateway.ts:12
    failed 2 of 4 times, from POST /orders
```

| 種類 | 知らせるもの |
|---|---|
| 通っていない | 実際には通ったのに、テストでは一度も通らなかった関数。通った Trace の多い順に並べ、呼び出し元もテストで通っていなければ、その下にまとめる |
| 失敗していない | テストでも通るが、失敗したのは実際の利用だけの関数。下の Span から伝わった失敗は数えず、失敗が始まった関数だけを示す |

- **分かるのは、計装した関数を通ったかどうかまでです。** 通った関数にも、境界値などの試していない条件は残りえます。
- **回数は、渡した Trace の中での数です。** サンプリングしている環境では、まれな処理が Trace に入らないことがあります。
- **テストの記録は、最後の `verify` だけを使います。** テストが複数あるなら、`--command "npm test && npm run test:e2e"` のようにまとめて実行するか、`--tests <file>` を繰り返して Trace を渡します。
- 利用とテストの Trace は、同じ計画で計装したコードから記録してください。計画にない Span 名と、複数の関数が使う Span 名は比べずに、名前だけを知らせます。
- 読む形式と使う情報は `tune` と同じです。見つかっても終了コードは 0 です。

## 設定

`radiosonde.config.json`（任意）:

```jsonc
{
  "tsconfig": "tsconfig.app.json",
  "include": ["src/**"],
  "exclude": ["src/generated/**"],
  "llm": {
    "provider": "anthropic",
    "model": "claude-opus-5-6",
    "effort": "medium",              // low / medium / high / xhigh / max
    "allowSendingCode": false,       // true なら確認せずに送る
    "language": "Japanese",          // 理由を書く言語
    "guidance": "決済と在庫の処理を重視する"
  },
  "runtime": {
    "file": "src/radiosonde-runtime.ts",  // ヘルパーの置き場所。既定はソースの一番上のディレクトリ
    "importPath": "~/radiosonde-runtime", // 既定ではプロジェクトの書き方に合わせる
    "recordExceptionDetails": false
  },
  "apply": {
    "wrap": "auto",                  // "body" なら、どの関数も本体を包む
    "formatCommand": "npx prettier --write", // 変更したファイル名を後ろに付けて実行する
    "checkCommand": "npx tsc --noEmit"
  },
  "check": {
    "failOn": []                     // 例: ["lost"]。見つかったら check を失敗させる種類（new / changed / lost）
  },
  "verify": {
    "start": "npm start",
    "readyUrl": "http://localhost:3000/health",
    "command": "npm run scenario",
    "timeoutSeconds": 120            // 起動と実行を合わせた上限
  }
}
```

`apply` は書き込んだあとに `formatCommand`、`checkCommand` の順で実行し、どちらかが失敗したら変更を取り消します。`formatCommand` を使うと元のソースを `.radiosonde/` に残し、`rollback` でそのまま戻します（適用後に編集したファイルは、包みだけを外して formatter をかけます）。`checkCommand` があると Radiosonde 自身の型チェックを省くので、大きなプロジェクトでは設定したほうが速くなります。

既定の `wrap: "auto"` は、関数の後ろに `export const` の行を足すことがあります。宣言の順序を検査する lint（`const` を関数より前に置かせる規則など）があるなら、`"body"` が合います。本体の字下げは変わりますが、宣言は動きません。計装済みのコードに反映するには、`rollback` してから `apply` します。

例外のメッセージには引数の値が入りうるので、既定では例外の型だけを Span に残します。メッセージとスタックも残すには `recordExceptionDetails` を `true` にします。引数、戻り値、ローカル変数は記録しません。

## 計装しないもの

- generator 関数、constructor、getter / setter
- React のコンポーネントとフック、`*.client.*`、`"use client"`、DOM を使うコード、それらからしか呼ばれない関数
- すでに手書きの Span がある関数
- 包むと型や意味が変わる関数
- プロジェクトルートの外にある関数（Call Graph には載ります）

`async` でない関数が Prisma や Knex のような遅延クエリを返す場合、Span はクエリの実行を待たずに終わります。待つとクエリが二重に実行されるためです。

## サンプル

[`examples/order-api`](examples/order-api) は Express + TypeScript + PostgreSQL の小さな API です。コミットしてあるのは計装前の状態です。

```sh
npm ci && npm run build               # リポジトリのルートで
cd examples/order-api && npm ci && npm run db
alias radiosonde="node ../../dist/cli/main.js"
radiosonde apply && radiosonde verify && radiosonde rollback
```

`npm run db` は Docker で PostgreSQL を起動します。手元の PostgreSQL を使うなら、`DATABASE_URL` で接続先を指定してください（既定は `postgres://postgres:postgres@localhost:5432/orders`）。

冒頭の Trace は、このサンプルで `verify` を実行した結果から、Express と pg の Span を省いたものです。付属の計画では、`OrderService.placeOrder` と同じ時間を測ることになる `OrderController.createOrder` を外しています。

## 開発

```sh
npm ci
npm test
npm run typecheck
```

- `src/analyzer`: TypeScript Compiler API による関数の抽出と Call Graph
- `src/planner`: LLM への入力、回答の検証、計画の組み立てと追加
- `skills/radiosonde`: Claude Code 用の skill
- `src/auto.ts`: 判断から確認までの一連の流れと、失敗したときの取り消し
- `src/tuner`: 記録した Trace の読み込みと、計画への提案
- `src/check.ts`: 計画と今のコードの比較
- `src/untested.ts`: 実際の利用とテストの Trace の比較
- `src/transformer`: 計装の追加と削除、生成するヘルパー
- `src/verifier`: ヘルパーの検査と、アプリケーション実行時の Span の記録

変換方式を選んだ理由は [docs/transform-strategy.md](docs/transform-strategy.md) にあります。
