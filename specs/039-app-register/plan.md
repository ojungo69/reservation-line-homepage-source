# 計画

2026-12-29 · [仕様](spec.md) · [作業表](tasks.md)

## 変える所

| ファイル | 変えること |
|---|---|
| `src/runtime-config.ts`、`src/app-api/routes.ts`、`desk.ts` | 組 `register`、署名が必要な登録経路、`registers` |
| `src/app-api/customers.ts` | 入力と回数の検査、再送、一致候補の応答 |
| `src/app-api/writes.ts` | 登録の操作番号と結果照会。予約を読まずに顧客番号を返す |
| `src/admin/customer-create.ts` | 入力検査を共用し、登録時の再照合と端末の記録を加える |
| `src/admin/settings-common.ts` | 操作番号の対象種別を読み、作成時刻も要求の時計で書く |

## 決めたこと

- `signed` で認証した人と端末を使う。入力を検査し、回数の上限を確かめてから、`app:register:<UUID>` の成功を探す。一致候補を先に見ると、自分の登録が再送を止めてしまう。
- `findMatchingCustomers` は 21 件目まで読み、20 件に収まるかを判定する。電話番号は国内表記と国際表記を共通の関数で照合する。
- `createAdminCustomer` の同じ D1 バッチで、`adminWriteGuard` の直後に `unseenCustomerGuard` を置く。未確認の一致があれば全体を戻し、同じ番号の成功、一致候補の順に読み直す。管理画面の登録にはこの照合を加えない。
- 成功の監査は `customer.create_manual` の 1 件だけ。照会は有効な `admin_action` のうち対象が顧客で成功したものに限る。操作番号は 24 時間有効。移行は不要。
