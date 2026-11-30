# Quickstart: 同じ電話番号のお客様の予約になることを確認画面で知らせる

## 前提

- Node 24・npm 12.2.2。同じコマンドの中で先に `nvm use 24` を実行する。
- 依存は CI と同じ形で入れる: `npm ci --ignore-scripts` と `npm ci --ignore-scripts --prefix admin-app`。

## 自動の確認

```bash
nvm use 24 >/dev/null && npm run test:unit -- test/admin-customer-phone-match.test.ts
nvm use 24 >/dev/null && npm run test:unit && npm run test:worker && npm run typecheck && npm run knip
nvm use 24 >/dev/null && npm run admin:test && npm run admin:typecheck && npm run admin:build
git diff --check
```

期待する結果:

- `test/admin-customer-phone-match.test.ts`: 役割（owner・system_admin・staff）とお客様の状態（有効・自店舗・他店舗・アーカイブ済み・自店舗のアーカイブ済みと他店舗の有効の 2 行・ブロック中・ブロックと有効の 2 行・該当なし）ごとに、照会の答えと、同じ電話番号で作った予約の入り先が一致する。ブロック中は該当なしと同じ答えで、作成は今どおり `customer_blocked`。照会の前後で予約・顧客・監査・冪等の記録が変わらず、照会の間の出力に電話番号（入力した形と読み替えた形）・要約値・名前が出ない。作成が受け付けない形の番号では顧客の行を読まない。電話番号をクエリで渡しても受け取らない。
- `admin-app` の試験: 確認画面の 4 つの状態（照会中・一致・一致しない・失敗）と、どの状態でも確定でき、送る内容が今と同じこと。照会は読むだけの `POST` で、宛先は `/api/admin/customers/phone-match` だけ（電話番号は本文）。照会中に閉じると照会を取り消す。答えが届いた後は、開いている間に照会し直さない（失敗の後に通信が戻ったときは照会し直す）。
- `test/admin-authz-matrix-sync.test.ts` と `test/sentry-traces-sampler-path-normalize.test.ts` が、新しい経路を含めて通る。

## 手で確かめること（非公開側への採用の後、確認用環境）

架空のお客様と先の日付だけを使う。電話番号・名前を記録や画面の写しに残さない。

1. オーナーで、既存のお客様と同じ電話番号を「新規のお客様」に入れ、確認画面を開く。そのお客様の名前と「同じ電話番号の〇〇様の予約になります」が出る。
2. 登録の無い電話番号では、入力した名前が出て、行は出ない。
3. 店舗スタッフで、他店舗だけのお客様の電話番号を入れる。入力した名前が出て、行は出ない。
4. 新しい予定表の空き枠からも、1〜3 が同じになる。
5. VoiceOver で確認画面を開き、行が読まれる。
