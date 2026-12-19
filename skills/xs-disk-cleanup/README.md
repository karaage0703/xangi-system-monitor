# ディスク整理

「ディスク整理して」と頼むと、AIが大きな項目を調べて選択画面を作ります。Discordの添付HTMLはダウンロードしてブラウザで開きます。チェックを入れると空き率の見込みが変わります。確認画面から承認文をコピーして元の会話に送ると、選んだ項目だけを再確認して削除します。ゴミ箱は経由しません。

対象PCでは次のコマンドで表示したURLを同じPCのブラウザで開くと、確認画面から直接削除できます。URLは本人だけで扱ってください。待ち受けは127.0.0.1で15分、確認票は発行から24時間以内に1回使えます。

```bash
uv run python skills/xs-disk-cleanup/scripts/disk.py serve "$key"
```

## システムモニターで使う

対象workspaceで WORKSPACE_PATH をルートに合わせ、prepare 後に `uv run python skills/xs-disk-cleanup/scripts/disk.py monitor "$key"` で候補を登録します。登録だけでは削除されません。

## 測定と評価

Linux、Python 3.11以上、uv、GNU du、Git、lsofを使用します。Dockerの集計にはローカルDockerが必要です。外部AIのAPIキーは不要です。AIが[手順](SKILL.md)に沿って調べ、次の形式の評価ファイルを作ります。数値は毎回scanから読み取ります。

```json
{
  "goal": 70,
  "groups": ["~/work/tmp"],
  "warnings": ["割合は総容量に対する値です。"],
  "items": [
    {"kind":"info","name":"~/work/tmp","summary":"実験ログが混在","risk":"保管状況が不明なので保留","restore":"バックアップを確認"}
  ]
}
```

groups は測定した親子重複のない絶対パス（先頭の ~ も可）。items は同じ項目を重ねて集計しません。info は表示専用。file は name にファイルパス、sha256 に64桁のハッシュを指定。image は name にタグ付きの名前、digest にリポジトリ名を含む配布元の RepoDigest を指定します。容量はファイルの割当量またはDockerの専有サイズです。ディレクトリの一括削除やボリューム削除は扱いません。

## 困ったとき

- プレビューで操作できない場合はブラウザで開き直し、コピーできなければ表示文を手動で選択します。
- 期限切れ、使用中、内容変更で止まったら再調査します。確認票と結果は WORKSPACE_PATH（未設定ならホーム）の .xangi/disk-cleanup 配下に残ります。実行途中に失敗しても既に消した項目は元に戻りません。
- 測定できなかった場所は「その他」に含まれます。権限や共有データの影響で見込みと実測が異なります。

## 検証と参考

`uv run python -m unittest discover -s skills/xs-disk-cleanup/tests`。このワークスペースでの整理作業を基に作成。外部のコードや配信ライブラリは使っていません。
