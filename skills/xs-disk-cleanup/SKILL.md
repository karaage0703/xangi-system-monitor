---
name: xs-disk-cleanup
description: ディスクの空き率と占有率を図示し、大容量候補の用途・削除の影響・復元方法をAIが説明する。「ディスク整理」「空き容量を増やしたい」「不要なファイルを選んで削除」「ディスク整理 KEY 選択ID」で使用。個別承認後だけ削除する。
---

# ディスク整理

本人が選んだものだけを扱う対話型スキル。承認文が届いたら Step 4 へ進む。

## Step 1　範囲を決めて実測

対象マシンとマウントを確認する。目標はユーザー指定の空き率、指定がなければ70%を表示上の目安とする。目標は削除許可ではない。既存の作業ファイルを上書きしないよう毎回、新しい作業先を作る。

```bash
umask 077
d=$(mktemp -d /tmp/disk-review.XXXXXXXX)
tool=skills/xs-disk-cleanup/scripts/disk.py
df -B1 .
uv run python "$tool" scan --docker "$HOME" > "$d/scan.json"
```

[WORKSPACE]で実行。Docker未使用なら --docker を外す。長い集計は終了コード0と出力非空を確認し、errors の権限不足等を開示する。sizes は2階層、100 MiB以上。深い箇所は対象を絞り、重複しないルートをまとめて再計測する。比率はユーザーが使える空きバイト÷総容量。予約領域や共有データを空きに加えない。

## Step 2　AIが1件ずつ調べる

拡張から inventory.json の場所と Step 2 のみを指定された場合、集計は完了済み。指定された同じフォルダの review.json だけを作成して終了する。prepare・monitor・削除は実行しない。

上位のフォルダとファイルを確認し、[README](README.md) の形式で review.json を作る。由来、実行中・停止中の参照、消した後の不便、復元可否と費用、判断の根拠を日本語で簡潔に記す。推定は明記する。ログや本人の記録を使う場合は 利用先の出所確認ルールを先に読み、発言者と日時、引用と実測を原文で照合する。過去の実験記録を現在の承認に転用しない。

- image は docker image inspect でタグと配布digest、docker ps -a で参照、設定と起動スクリプトで用途を確認する。配布元の同じdigestのmanifestと対象アーキテクチャのconfig IDを照合。配布未確認、戻し用、複数タグ、使用中、外部Dockerホストなら選択対象外。
- file はワークスペースの tmp 内にある再取得・再生成可能な通常ファイルのみ。sha256sum、原本との一致、使用中のプロセス、コンテナのマウント、参照先を確認する。成果物は 利用先の保管ルール に従う。
- info は保留。原本、Git内部、フォルダ、秘密、共有・使用中・由来不明は選べない形にする。パスや内容が機密なら内訳にも出さない。

## Step 3　選択画面を渡す

手動で本人が拡張画面に候補の登録を依頼した場合は、親のワークスペースをカレントにして WORKSPACE_PATH をそのルートに合わせる。prepare の後に以下を実行する。拡張に表示する候補だけを登録し、画面上の確定は本人に任せる。調査依頼では削除操作も代理クリックも行わない。既存の確認票は置き換わる。

```bash
export WORKSPACE_PATH="$PWD"
key=$(uv run python "$tool" prepare "$d/scan.json" "$d/review.json")
uv run python "$tool" monitor "$key"
```

拡張が利用できない場合と添付指定時は以下を使う。

```bash
key=$(uv run python "$tool" prepare "$d/scan.json" "$d/review.json")
uv run python "$tool" html "$key" > "$d/disk.html"
```

終了0・非空・表示内容を確認し、Discordでは MEDIA: に絶対パスを添える。誰にどのキーを発行したか元の会話に記録する。本人が対象PCで直接操作したい場合は同一PCで serve を使える。外部公開はしない。

## Step 4　Discordで承認文を受け取った時の削除

本人が同じ会話で今回の確認票から送った「ディスク整理 KEY 選択ID D1,D3 を削除して」だけをその範囲の承認として扱う。発行先、キー、元の一覧、24時間以内かを照合。元の発言が不明、転載、単なる「OK」、内容の食い違いなら保留。入力をシェルとして実行せず、16桁小文字hexのキーと D＋数字の各IDを別引数にする。

```bash
tool=skills/xs-disk-cleanup/scripts/disk.py
uv run python "$tool" apply "$key" D1 D3
# 例のIDは本人が指定したものに置換。表示対象と承認が完全一致し、再調査でも用途・復元性に変更がない時のみ
uv run python "$tool" apply "$key" D1 D3 --execute
```

処理が途切れたら [STATE_DIR]/disk-cleanup/KEY/result と実物を確認。失敗・残存・未処理を分け、再実行は新しい確認票を発行する。

## 使用例と出力

「ディスク整理、空きを70%にしたい」→ 空き率、目標との差、候補と保留理由、選択用HTML。実行後はIDごとの結果、実測増減、現在の空き率と目標との差を伝える。

## 完了前チェックリスト

- 本人の選択と対象、表示範囲、保留理由を確認した
- 実行時は対象の残存、空き容量、未処理を再確認した
- 本体テキストを整形して出力した。Discordは手動送信・削除・編集をせず最終応答前に本文を検査した
