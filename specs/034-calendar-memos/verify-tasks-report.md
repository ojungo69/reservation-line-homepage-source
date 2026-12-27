# 034 メモ　独立した確認

2026-12-27。実装した会話とは別のエージェントが、`5ce318c` の[作業表](tasks.md)の `[x]` を、コードと試験で確かめた。その後に直した分は、同じ変更の中で確かめ直した。

- `test/calendar-memos.test.ts` と `test/app-api-desk.test.ts` は 64 件、Worker の `test/calendar-memos.worker.test.ts` は 2 件、管理画面の 3 ファイルは 348 件が合格した。
- 行の番号と件数は、`5ce318c` のもの。
- 試験を先に書いた順番は、squash マージの履歴からは確かめられない。

## 判定

VERIFIED 8 件、PARTIAL 0 件、WEAK 1 件。

| 項目 | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | `test/calendar-memos.test.ts` が、重なり、題名と時刻の変更、行の数、動かした予定、書く直前に取られた枠（新しい予定と、動かした予定）、台帳と履歴に題名が無いことを確かめる。 |
| T002 | ✅ VERIFIED | test/calendar-memos.test.ts の 'lists no memo once the event is %s'（削除、空き時間、同じ時間帯の終日、5 分刻み外、取り込み）。繰り返し化は 'drops a memo whose plan was made into a series ...' と 'lists no memo for an event the nightly walk no longer sees'。 |
| T003 | ✅ VERIFIED | src/google/import-sync.ts の recordGoogleEventConflict が、重なりの時だけ台帳に overlap_conflict_id を入れ、控えの題名と時刻を同じ batch で更新する。取り込みの経路と slot_locks の一意違反の経路から呼ばれる。 予約管理で作った自分の枠をメモにしないことは、戻した試験が確かめる。 |
| T004 | ✅ VERIFIED | 期間、日またぎ、題名なし、控えが消えた場合、店舗の今のカレンダーでないもの、付け替えた店舗を `test/calendar-memos.test.ts` が確かめる（後ろの 2 つは戻した試験）。手で解決した控えもメモに残ることは、`follows a new title and a new time …` の終わりが確かめる（これも戻した）。 |
| T005 | ✅ VERIFIED | `src/google/calendar-memos.ts` は `src/admin/operations.ts` の `listAdminExternalBlocks`（`/external-blocks`）と `src/app-api/desk.ts` の `readDesk` から呼ばれる。店舗の範囲は戻した試験、伏せる試験は `test/app-api-desk.test.ts` にある。店舗の絞り込みを外すと、戻した試験だけが落ちる。 |
| T006 | ✅ VERIFIED | `slot_locks` と `external_blocks` が変わらないこと、`/desk` の空き時間が変わらないこと、画面の枠と範囲選択が変わらないことを確かめる。公開の空き枠と予約の保存を、メモがある状態で呼ぶ試験は無い（どちらの処理も `src/google/calendar-memos.ts` を使わない）。ミニモの判定は 035 で変えたので、作業表の文を直した。 |
| T007 | ✅ VERIFIED | admin-app/src/components/calendar-v2/memos.test.tsx と admin-app/src/pages/schedule-v2.test.tsx が、表示、押した時の文、「Google」を切った時、範囲選択と空き枠、題名だけの変更、memos の無い答え、日の一覧、権限の変更を確認する。今回すべて成功。 |
| T008 | ✅ VERIFIED | admin-app/src の types/api.ts、components/calendar-v2/{use-calendar-days.ts, body.tsx, column.tsx, event.tsx}、pages/schedule-v2.tsx に memos の型、読み、比較、描画、ダイアログがあり、ページまでつながっている。 |
| T009 | ⚠️ WEAK | 公開 PR #233 の本文に、架空データで日と週、明暗、高コントラスト、1440・1180・390 px を見た記載がある。同 PR にはレビュー投稿があり、merged。 見た目の確認は本文の記載だけで、画像などの記録は無く、今回も画面は見ていない。本文は実機の電話では未確認と述べている。 |

## 直したこと

初回は、店舗の範囲、カレンダーを付け替えた店舗、予約管理の自分の枠、書く直前に取られた枠の 4 つの試験が無かった。035 の変更（#236）で同じファイルを書き直したときに落としたもので、そのまま戻した。戻す前は、`/external-blocks` のメモから店舗の絞り込みを外しても、関係する 398 件が全部通っていた。コードの欠けは無かった。
