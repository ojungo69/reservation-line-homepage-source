# 計画

2026-12-29 · [仕様](spec.md) · [作業表](tasks.md)

## 変える所

| ファイル | 変更 |
|---|---|
| `runtime-config.ts`、`app-api/routes.ts`、`desk.ts`、`sentry-path-templates.ts` | 組、署名付きの入口、可否、経路の伏せ字 |
| `app-api/bookings.ts`、`customers.ts`、`writes.ts` | 詳細と可否、編集・取消、操作番号と照会 |
| `routes/admin-api.ts`、`admin/customer-profile.ts` | 管理画面の検査、電話の鍵、監査、改名時の同期依頼を共用 |
| `admin/customer-create.ts`、`customer-actions.ts`、`settings-common.ts` | 自分を除く一致、条件付きアーカイブ、期限切れの操作番号 |

## 決めたこと

- 編集は更新条件に変更欄ごとの `IS ?` を置く。未確認の一致も同じ D1 バッチで検査し、失敗時に読み直して理由を返す。管理画面の入力は変えない。
- 登録元と時刻には 039 の端末付き作成監査を使う。取消の可否とアーカイブの更新条件を共用する。履歴は状態を問わず数える。
- 本人・操作番号・対象の組合せを既存のハッシュで確かめる。監査には端末と変更の印や文字数を残す。本文や結果の保存、移行は要らない。
