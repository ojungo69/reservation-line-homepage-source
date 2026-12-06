# Quickstart: 予約のメニューの変更を確かめる

## 1. 手元の試験（公開 source）

同じコマンドの中で Node 24 に切り替えて流す。

```bash
nvm use 24 >/dev/null && npm run typecheck && npm run knip
nvm use 24 >/dev/null && npm run test:unit -- test/migration-reservation-menu-change-operations.test.ts test/admin-reservation-menu-change-request.test.ts test/admin-reservation-menu-change-preview.test.ts test/admin-reservation-menu-change-commit.test.ts test/admin-reservation-menu-change-recovery.test.ts test/admin-reservation-menu-change-switch.test.ts test/reservation-reminder-dispatch.test.ts test/notifications-reminder-menu-change.test.ts test/notifications-reminder-version-supersede.test.ts test/admin-authz-matrix-sync.test.ts test/admin-error-codes-drift.test.ts test/sentry-traces-sampler-path-normalize.test.ts
nvm use 24 >/dev/null && npm run test:unit
nvm use 24 >/dev/null && (cd admin-app && npm test)
```

期待: すべて通る。新しい試験は、変更の前のコード（`7f63b7f`）で落ちる。

確かめる場面（[contracts](contracts/reservation-menu-change.md)・[data-model](data-model.md)・[research](research.md) を参照）:

1. 確定の予約（10:00 開始、カット 60 分、予約の長さ 65 分）をカラー 90 分に変える: 予約の長さ 95 分、終了 11:35、枠が付け直され、`reservation_services` が 1 行、`service_id` がカラー、版 +1、Google の仕事 1 件、監査 1 件、通知の仕事 0 件、操作行 `succeeded`。施術の合計 235 分なら予約の長さ 240 分、240 分なら `invalid_request`（5 分刻みのメニューで作れる、上限を超える最小の合計）（片付けの 5 分を二重に足さない）。
2. 直後に別の予約・同じお客様の予約・外部ブロックがある: `slot_unavailable` / `customer_time_conflict`、何も書かれない。
3. 閉店を過ぎる・休業日にかかる: `outside_business_hours` / `store_closed`。
4. 予約の長さが同じメニューへの変更: 枠は付け直さない（`lockPlan: "unchanged"`）、メニューの一覧と `service_id` だけが変わる。外部ブロックに重なっている今の予約でも `succeeded`（長さが同じなら外部ブロックを条件にしない）。
5. 承認待ち: 状態と承認の期限が変わらず、枠は `pending` のまま期限を保つ。承認の期限が過ぎたが期限切れの処理の前の承認待ちも変えられ、期限は変わらない。
6. チェックイン済みで開始を過ぎた予約: 変えられる。完了・キャンセルなどは `invalid_transition`。古い版で完了の予約に送ると、状態より先に版を見るので `version_conflict`。
7. 確認の後に版が変わった: `version_conflict`。確認の後に新しく足すメニューが無効にされた: `service_not_available`（batch の中の確かめを含む）。確認の後に今付いている有効なメニューが無効にされた: `preview_stale`（確かめと batch の間なら `service_not_available`）。無効になった今付いているメニューを残し、もう 1 件足す変更は通る。
8. 応答を落とした後の照合（`?mode=check`）: 保存済みなら replay、未保存なら `operation_not_applied` を確定し、その後の同じ鍵の commit は何も書かない。同じ鍵の送り直しは 1 回分だけ。
9. 切り替え（`test/admin-reservation-menu-change-switch.test.ts`、`test/admin-calendar-v2-switch.test.ts` が手本）: `ENVIRONMENT=production` で `/me` の `menuChange` は false、preview は `feature_disabled`、commit も書かずに `feature_disabled`、照合は新しい行を書かない（行が無ければ `feature_disabled`、`started` の行があれば `idempotency_in_progress` で、行は `started` のまま）。`staging` と `local` では `menuChange` が true。`/me` の 2 つの返し方（`local` と通常）の両方を見る。
10. リマインダー（`test/reservation-reminder-dispatch.test.ts` と送信の試験、research D7）:
    - 届いたリマインダーがある確定の予約のメニューを変える: 新しい仕事を作らない。続けて開始時刻を変えると、今どおり作る。
    - queued・retryable・processing のリマインダーがある予約のメニューを変える: 新しい仕事を作らず、その仕事が古いとして閉じられずに送られる（retryable で前の送信が届いていれば、送り直しは 409 で「届いた」になる）。
    - 届いたリマインダー → 時刻の変更で作られた未送信の仕事 → メニューの変更: 新しい仕事を作らず、時刻の変更の後の仕事が送られる。
    - dead のリマインダー、月の上限で送らなかったリマインダー → メニューの変更: 作らない。
    - 時刻の変更とメニューの変更が混ざって上がった版: 今どおり古い仕事を閉じ、新しい版で作る。
    - 古いとして閉じられていた前の版の仕事 → メニューの変更: 今の版で作る。
11. 権限（research D15）: 店舗スタッフが他店舗の予約に送ると `forbidden`（予約の中身を返さない）。確保の後・batch の前に権限を取り消す、または確保の前に予約の店舗が変わると、`forbidden` で予約・メニュー・ロック・仕事・監査が変わらない（確保の後に予約の店舗が動いたときは、オーナーは `operation_not_applied`、店舗スタッフは `forbidden`。research D15）。成功の後に所属が変わったスタッフの同じ鍵の commit・照合も `forbidden`。
12. batch の割り込み（research D16、`admin-reschedule-commit.test.ts:581–612` の `holdNextStatement` が手本）: 確保と batch の間に照合を挟む場面と、別の書き込みで版を上げる場面。どちらも `reservation_services`・予約・ロック・仕事・監査が変わらず、結果は `operation_not_applied`。
13. 要求の形: preview の 4 項目目、commit の項目の過不足、形の違う冪等キー・照合値、129 字のメニュー ID、文字列でない要素は、DB に触れずに `invalid_request`。preview・commit・照合は、管理画面の書き込みの回数の制限（共通の入口）に入り、上限では 429 の `rate_limited`。
14. batch の大きさ（research D14）: 48 枠・12 件の変更で、文の数が 167 以下、各文の bind が 100 未満。
15. Sentry: 2 つの入口の経路が `:id` の型にまとまる（`test/sentry-traces-sampler-path-normalize.test.ts` の整合の試験）。
16. 管理画面:
    - 4 つの画面で、`/me` に `menuChange` が無い・false のときは今と同じ（既存の試験が変わらず通る。詳細の DOM が同じ）。
    - あるときは「メニューを変更」→ 選ぶ → 確認の表 → 変更、閉じた後のフォーカス、ダイアログの読み上げの名前。
    - 結果不明の後に、ダイアログ・詳細を閉じる、別の予約やページを開く、管理画面の外枠を入れ替える: 鍵が残り、戻ると「確認する」が出る。24 時間で消える。
    - メニューの送信中・結果不明の間、承認・却下・時刻・長さ・変更を戻すを押せない。閉じる操作と「カルテを開く」は送信中だけ止まり、結果不明の間は閉じられる（戻ると「確認する」が出る）。時刻の変更の送信中・結果不明の間、「メニューを変更」を押せない。
    - どの失敗（`feature_disabled` を含む）でも、旧い書き込みの経路へ送らない（メニューの変更の入口のほかへの送信が 0 回）。
    - 件数（12 件）と施術時間（235 分）の限度の説明が作成の画面と同じ。Google の行は、店舗が Google につながっているときだけ出る。
    - 無効の今付いているメニューが一覧に出て、注意の文が付き、合計が正しい。`serviceIds` が無い予約は、代表のメニュー 1 件から始まる。
    - `feature_disabled` を受けると、`/me` を取り直すまでボタンが消える。
    - 作成の画面のメニューの選び方の DOM が、切り出しの前と同じ。

## 2. staging（非公開側に採用した後）

`AGENTS.md` のとおり、架空のお客様・先の日付の予約だけを使う。作る前に、staging の店舗の Google カレンダーが本番のどのカレンダーとも違うことを、値を出さずに確かめる。

1. staging の管理画面をオーナーのアカウントの Chrome で開く（Cloudflare Access のログイン画面が出たら止める）。
2. 予定表（今の画面と新しい画面）・予約一覧・顧客の画面で予約の詳細を開き、「メニューを変更」が出ることを確かめる。
3. 架空の予約で、長くする・短くする・同じ長さのメニューへの変更を行い、確認の表・終了時刻・予定表の表示・Google の予定の題名と終了時刻（同期が動いていれば 10 分以内）を確かめる。「メニューを変更」から変更まで、4 操作・1 分以内でできることを手で測る（SC-001）。
3b. 京都店の架空の先の日付の予約で、メンズのメニュー「メンズ｜全身脱毛（口周り・VIO込み）」と「フェイシャル｜ハイドラフェイシャル＋フォト」が付いているものを、通常の「脱毛｜全身脱毛（口周り・VIO込み）」（同じ 55 分）に付け替える。終了時刻は変わらないこと、Google の予定の題名からメンズの印が消えること、管理画面の詳細に新しいメニューが出ることを確かめる。お客様のページ（`/api/public/my-reservations`）は、予約に結び付いた LINE の本人にしか予約を出さないので、LINE の無い架空の顧客では出ない。staging の LINE のテスト用アカウントに結び付けた架空の顧客で予約を作り、そのアカウントでお客様のページを開いて確かめる。そのアカウントが無いときは、お客様のページの確認を「未確認」と記録し、自動試験（`test/admin-reservation-menu-change-commit.test.ts` の `/api/public/my-reservations` の試験）が確かめていると書く。本番を開いた後に、オーナーがこの付け替えを実際の 4 件の予約でそのまま行うため（2026-12-06）。
4. 次の予約と重なる長さへの変更が断られることを確かめる。
5. コンソールのエラーが無いことを確かめる。
6. 画面のスクリーンショットをオーナーへの報告に付ける（お客様の個人情報が写らない架空の予約だけ）。

## 3. 本番（PR-B の昇格の後、PR-C の前）

本番の管理画面は開かない。本番でオフであることは、1 の 9 の試験（`ENVIRONMENT=production`）と、配備した SHA が試験を通した SHA と同じことで確かめる。本番の配備の smoke の試験は `/me` を読めないので、証拠にしない。本番の予約は変えない。

## 4. 本番を開いた後（PR-C の昇格の後）

確認用環境で問題が無かった後に、オーナーの確認を待たずに開く（2026-12-06 のオーナーの承認）。エージェントは本番の画面を開かず、本番の予約を変えない。確かめは、1 の 9 の試験の本番の期待を true に変えたものと、配備した SHA。確認用環境の画面は、この後にオーナーへ報告する。オーナーが本番の画面で確かめたら、結果を tasks.md に記録する。
