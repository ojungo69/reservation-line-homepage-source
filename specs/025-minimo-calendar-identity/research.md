# 判断の根拠

架空の確定予約で、Google の初回登録が成功してから応答を記録する前に日時変更と古い予定の取り込みが重なると、別の予定が旧枠を確保し、元の自動予定の識別番号の保存に失敗した。登録が失敗したと決めて新しい番号で再送することも、所有情報を写した候補の先頭を使うことも安全とはいえない。

[Google の予定作成ガイド](https://developers.google.com/workspace/calendar/api/guides/create-events) と [登録 API の識別子要件](https://developers.google.com/workspace/calendar/api/v3/reference/events/insert) に従い、送信前に UUID v4 のハイフンを除き、小文字の16進数字32文字の先頭に `mn01` を付けた36文字を予定IDとして確保する。[重複応答](https://developers.google.com/workspace/calendar/api/guides/errors) は再照合の対象とする。

ジョブごとに識別番号を作ると日時変更で変わる。処理済みのジョブや履歴には保存期限もある。未確定の作成先を外部予定単位で保持すれば、既存の確定済みの識別番号を仮の値で埋めずに済む。SQLite の制約、既存のバッチ、現在の Calendar クライアントを使い、依存ライブラリや外部サービスを追加しない。
