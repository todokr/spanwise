---
name: radiosonde
description: 実装したコードの計装（OpenTelemetry の Span）を radiosonde auto で更新する。サーバー側の機能の追加や変更を終えたとき、または計装や Span の更新を頼まれたときに使う。文書、スタイル、テストだけの変更には使わない。
---

# 計装を更新する

`radiosonde.plan.yaml` があるディレクトリで実行する。なければ、最初の計画はまだ作られていない。計画は人が確認して決めるものなので、自分では作らず、`npx radiosonde plan` が要ることを伝えて終わる。pnpm のプロジェクトでは、`npx` を `pnpm exec` に読み替える。

コードの変更をすべて終え、型チェックが通ってから始める。

## 手順

1. 判断が要る関数を調べる。

   ```sh
   mkdir -p .radiosonde
   npx radiosonde auto --dry-run --json > .radiosonde/questions.json
   ```

2. `.radiosonde/questions.json` を読む。`messages` が空なら、判断する関数はないので 4 に進む。
3. 関数ごとに Span を付けるかを決め、`.radiosonde/answers.json` に書く。形は `answerSchema` に従う。`messages` が複数あっても、回答は 1 つの `decisions` にまとめる。`<functions>` の関数にはすべて答え、`<already_decided>` の関数には答えない。
4. 適用して確かめる。`messages` が空だったときは `--answers` を付けない。

   ```sh
   npx radiosonde auto --yes --answers .radiosonde/answers.json
   ```

   アプリケーションを起動して実行するので、数分かかることがある。

## 関数を選ぶ基準

`questions.json` の `system` に書いてある基準が正しい。要点は次のとおり。

- 付ける: 業務として意味のある処理、DB や外部 API との境界、時間や失敗を単独で見たい処理
- 付けない: 整形や検証などの小さな関数、別の Span と同じ時間を測るだけの関数、1 リクエストで何度も呼ばれる関数
- 1 リクエストの Trace を人が読める量にする。目安は 3〜10 個

`reason` には、関数の説明ではなく、付ける理由か付けない理由を書く。自分が書いたコードでも、迷ったら付けない。

## 失敗したとき

失敗すると、ソースも計画も実行前の状態に戻る。原因を直してから、手順 1 からやり直す。

- **`The verification failed`**: `.radiosonde/verify.log` を読む。サーバーや DB が動いていないことが多い。計装と関係なく失敗していないか、同じコマンドを単独で実行して確かめる。
- **`The answers leave out ...`**: 回答が足りないか、質問を出したあとにコードが変わった。
- **型チェックや formatter の失敗**: 表示された出力を読む。計装がなくても失敗するなら、先にそれを直す。

直せないときは、`--no-run` で確認を省いたり、計装のコードを手で書いたりせず、何が失敗したかを報告する。

## 結果の見せ方

コミットはせず、差分の確認を待つ。次のことを短く伝える。

- 付けた Span と、その理由。`not reached by the run` と出たものは、実行では確かめられていないと書く
- 測定して外した Span と、その理由。前からあった Span（`had a span before this run`）を外したときは、必ず分けて書く
- `Worth a look` と `Only suggestions` のうち、今回の変更に関わるもの
- `The application was not run` と出たときは、Span が出ることを確かめていないこと

`Nothing to do` なら、そう伝えるだけでよい。
