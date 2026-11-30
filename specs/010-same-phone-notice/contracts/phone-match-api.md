# Contract: `POST /api/admin/customers/phone-match`

「新規のお客様」の電話番号で手動予約を作ったとき、作成がどの既存のお客様を使うかを答える。読むだけ。

## 要求

- 認証: Cloudflare Access の JWT（`Cf-Access-Jwt-Assertion`）。管理画面のほかの API と同じ。
- 他サイトからの送信は、管理 API の共通の確認（`Sec-Fetch-Site`・`Origin`）で 403。
- 本文（JSON の object）:

```json
{ "phone": "090-0000-0000" }
```

- `phone`: 文字列。空白だけでなく、32 文字以内（作成の `customer.phone` と同じ）。
- 電話番号を URL・クエリで受け取らない。本文に店舗を入れても使わない（staff の店舗は認証で決まる）。

## 応答

どの応答も `Cache-Control: no-store`。

| 状態 | 本文 | いつ |
|---|---|---|
| 200 | `{ "ok": true, "existingCustomer": { "displayName": "..." } }` | 作成がそのお客様を使う |
| 200 | `{ "ok": true, "existingCustomer": null }` | 該当なし・アーカイブ済み・staff にとって他店舗・ブロック中（区別しない） |
| 400 | `{ "ok": false, "reason": "invalid_json" }` | 本文が JSON でない |
| 400 | `{ "ok": false, "reason": "invalid_request" }` | 本文が object でない、`phone` が無い・文字列でない・長すぎる・読み替えられない・作成が受け付けない形 |
| 401 / 403 | 認証の失敗の今の本文 | 認証できない |
| 403 | `{ "ok": false, "reason": "forbidden" }` | 店舗に紐付いていない staff |
| 429 | `{ "ok": false, "reason": "rate_limited" }` | 管理画面の送信の制限（利用者ごとに 10 分で 300 回）に当たった |
| 500 | `{ "ok": false, "reason": "missing_database" }` | D1 の結び付けが無い |

## 守ること

- 予約・顧客・監査・冪等の記録を書き込まない。
- 電話番号・要約値・名前をログに書かない。
- 答えは作成と同じ判定（`resolveNewCustomerByPhone`・`isBookingBlocked`・`isAcceptedPhoneForWrite`）から出す。作成が受け付けない形の番号は、お客様を探す前に `invalid_request` にする。
