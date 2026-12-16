# ローカル確認

Node と npm はこのリポジトリの指定版を使う。依存を導入し、型を生成した後、次を実施する。

1. `npm run test:unit -- --maxWorkers=4` で確定予約の日時変更、手入力の重なり、不一致、予約受付とその取り消し時の整合性を確認する。
2. `npm run test:worker` でローカル D1 の一括処理も確認する。
3. `npm run typecheck`、`npm run knip`、管理アプリの既存検証、`npm run cf:check` を実行する。

外部の予定やシステムの設定を変更しない。Google と Minimo は試験用の応答を使う。
