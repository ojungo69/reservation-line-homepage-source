# 035 動かした予定　独立した確認

2026-12-27。実装した会話とは別のエージェントが、`5ce318c` の[作業表](tasks.md)の `[x]` を、コードと試験で確かめた。その後に直した分は、同じ変更の中で確かめ直した。

- 関係する 7 ファイルの 453 件と、Worker の `test/calendar-memos.worker.test.ts` 2 件が合格した。全部の試験は、#236 の CI の記録で確かめた。
- 行の番号と件数は、`5ce318c` のもの。
- 試験を先に書いた順番は、squash マージの履歴からは確かめられない。

## 判定

VERIFIED 9 件、PARTIAL 0 件、WEAK 1 件。

| 項目 | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | test/calendar-memos.test.ts:149-197, 386, 396 と test/google-calendar-import.test.ts の "releases an already-imported block that is moved onto a taken time" が各条件を assert し、今回の実行で通過。実装は src/google/import-sync.ts の releaseLeftTime(1592) を recordGoogleEventConflict の db.batch 先頭(1649)で呼ぶ。 |
| T002 | ✅ VERIFIED | `test/calendar-memos.test.ts` が、取り直し、10 件の上限、権利を失ったとき、404・410・くり返し、503 と時間切れを確かめる。予約の取り消し・移動・期限切れは、鍵を消す 1 つの形で確かめる（作業表に書いた）。 |
| T003 | ✅ VERIFIED | src/google/calendar-memos.ts の freedMemosStatement と isTimeTakenSql を src/google/import-sync.ts が使う。takeInFreedMemos(4828)は full_reconcile 以外の取り込みの最後(4986)で呼ばれ、isTimeTakenSql は hasExternalBlockSlotConflict(1760)でも使う。 |
| T004 | ✅ VERIFIED | `test/minimo-sync.test.ts` と `test/minimo-outbound.test.ts` が、閉じる、開け直す、取り込んだ後、担当者 2 人、「ミニモ」の題名、題名だけの変更を確かめる。予約の直後の閉じ込みがメモの時間を使わないことは、足した行が確かめる。 |
| T005 | ✅ VERIFIED | src/minimo/outbound.ts の loadAvailabilityInputs が同じ db.batch で memoTimesStatement を読み intervals に加える。src/minimo/sync.ts の 4 か所から呼ばれ、test/minimo-outbound.test.ts:178 と test/minimo-sync.test.ts:525 が通過。 |
| T006 | ✅ VERIFIED | test/calendar-memos.test.ts:443-552 が、移動の両順・戻す・両方に共有と解除・重なり・ミニモ予約の予定の各場合・トリガーを assert し通過。実装は processMinimoEvent(src/google/import-sync.ts:3956)と移行 0073。 |
| T007 | ✅ VERIFIED | 移行 0073 と、取り込みの前の確かめがある。`test/calendar-memos.worker.test.ts` は、本物の D1 で取り直しと、足した試験で、店舗ごとの一意とミニモの番号のトリガーを確かめる。 |
| T008 | ✅ VERIFIED | docs/minimo-four-store-sync.md:71 と specs/034-calendar-memos/spec.md:33 に 035 へのリンクがある(commit 62ba88d で追加、HEAD に残る)。 |
| T009 | ⚠️ WEAK | PR #236 は merge 済み。head 45e5017 の CI run 52001093987 は success(単体 242 ファイル 7198 件、worker 16 ファイル 139 件、admin 127 ファイル 2536 件)。SonarCloud・Greptile・semgrep も success。 全部の試験はこの確認では流さず、CI の記録で確認した。CodeRabbit と Sourcery は SKIPPED。レビュー指摘のスレッド 1 件が未解決表示(outdated。後続 commit と test/calendar-memos.test.ts:222 で対応済みに見える)。手元のレビューの記録は commit 文面以外に確認できない。 |
| T010 | ✅ VERIFIED | 戻した 4 つと足した 3 つが `test/calendar-memos.test.ts`、`test/minimo-outbound.test.ts`、`test/calendar-memos.worker.test.ts` にある。 |

## 直したこと

初回は、T002 の時間切れ、T004 の予約の直後の閉じ込み、T007 の新しい索引を確かめる試験が弱かった。T010 で足し、索引、トリガー、閉じ込みの絞り込みをそれぞれ外すと落ちることを確かめた。コードの欠けは無かった。
