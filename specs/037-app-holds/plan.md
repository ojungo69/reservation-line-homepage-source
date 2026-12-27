# 計画

2026-12-27 · [仕様](spec.md) · [作業表](tasks.md)

## 変える所

| ファイル | 変えること |
|---|---|
| `src/runtime-config.ts` | 組 `hold` を足し、`local` と `staging` で開ける |
| `src/admin/external-blocks.ts` | 作る: いちばん早い始まりを受け取る（既定は今）、`minimoSlotGuard`、操作の記録に端末。消す: 終日の休業の写しを残す指定 |
| `src/app-api/blocks.ts`（新） | `POST /blocks`、`POST /blocks/:id/cancel` |
| `src/app-api/writes.ts` | 番号と断り方の部品を、`blocks.ts` からも使えるようにする。`readSent` に `hold` と `unhold` |
| `src/app-api/desk.ts` | `holds`。外の予定 1 件の形を、`blocks.ts` からも使えるようにする |
| `src/app-api/routes.ts` | 経路を 2 つ |
| `src/admin/admin-error-codes.ts`、`src/routes/shared.ts`、`src/sentry-path-templates.ts` | 新しい断りの番号と、記録に出す経路の形 |
| `specs/030-operator-app-api/contracts/app-api.md`、`docs/admin-authz-matrix.md` | 契約と、管理 API の表 |

移行は要らない。

## 決めたこと

- **作る順**: 形 → 回数の上限 → 済んだ番号か → 枠が 1 つか、予定に出る日か → `createAdminExternalBlock` → 合図。日を後に見るのは、夜中をまたいで送り直したときに、もう入っている番号を断らないため。済んだ番号を先に見るのは、題を直して送り直したときに、サービスが「中身が違う」と断るのを避けるため（030 の `POST /bookings` と同じ）。
- **いちばん早い始まり**は、引数で渡す。管理画面と、くり返しの登録（過ぎた回を `skipped_past` と数える）は、渡さないので、変わらない。
- **ミニモの予約**: 予約の入力と同じ `minimoSlotGuard` を、同じ束の、枠を取る前に置く。失敗は `slot_locks` の誤りになるので、今の読み替え（`slot_unavailable`）のまま。
- **済んだ予約**: 完了にすると枠を返すので、過ぎた時間では枠の押さえに当たらない。始まりが過去のときだけ、同じやり方の文をもう 1 つ置く。これからの時間は、早く終わった予約の残りも含めて、予定の「空き」と同じく入れられる。
- **休業の写し**: 先に読んで断るだけでは、読んだ後にひも付いたものを消してしまう。消す文の条件にも入れて、外れたら何も変えない。
- **断り方**: `invalid_time` は、予約では「営業時間の外」だが、ここでは形の誤り。別の表にする。
- **答えの `block`** は、予定にいまある形。もう無ければ `null`（後で消された番号を、もう 1 回送ったとき）。

## 危ないこと

- 組を閉じて戻すと、アプリからは消せなくなる。残ったものは、管理画面の予約カレンダーから消せる。
- 前の版の Worker へ戻しても、行の形は変わっていないので読める。
