# 036 人の変更の受け入れと知らせ　独立した確認

2026-12-27。実装した会話とは別のエージェントが、`5ce318c` の[作業表](tasks.md)の `[x]` を、コードと試験で確かめた。その後に直した分は、同じ変更の中で確かめ直した。

- 関係する 8 ファイルの 325 件が合格した。全部の試験は、#237 と #238 の CI の記録で確かめた。
- 行の番号と件数は、`5ce318c` のもの。
- 試験を先に書いた順番は、squash マージの履歴からは確かめられない。

## 判定

VERIFIED 10 件、PARTIAL 1 件、WEAK 0 件。

| 項目 | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | test/minimo-outbound.test.ts:209-305 が締切、予約・取り消し・移動・入れ替わり、予約の下を開けた場合、返事待ち、当日の途中と終わり、翌日の早い枠、担当者 2 人、権利の無い担当者を扱う。対象の試験は通った。 |
| T002 | ✅ VERIFIED | test/minimo-settle.test.ts の 103・118・132・147・163・182・193-261 行、test/minimo-sync.test.ts の「takes the days that a person changed…」「goes on closing and reopening…」「takes nothing as a person's change in preview」、test/minimo-priority.test.ts:153・230 が挙げられた場面を確かめる。対象の試験は通った。 |
| T003 | ✅ VERIFIED | src/minimo/outbound.ts:63 の carryOwnership を sync.ts:262 と settle.ts:47 が呼ぶ。sync.ts の carryDay は計画の前に保存し、settleDay は settledDayState を使う。closeOnly、diverged、retainDayHold、blockDay、reviewAvailability は src に無い。 |
| T004 | ✅ VERIFIED | test/minimo-inbound.test.ts:364-435 と 544 が新しい予約、移動、2 回目、メモ、手書きの写し、後から書かれた予定、別の担当者、終わった予約を扱う。377 行と 202 行は書き込みの失敗を扱う。 |
| T005 | ✅ VERIFIED | src/minimo/inbound.ts:135 と 206 が syncConflictAudit（src/minimo/state.ts:144、始まりの時刻と担当を持つ）を呼ぶ。inbound.ts は inbound-poll.ts:159 の applyInboundDay から使われる。 |
| T006 | ✅ VERIFIED | test/minimo-events.test.ts の 4 件が答えの形、48 時間、128 件と大きさ、出さない記録、巡回が実際に書いた記録を確かめる。test/operations-health.test.ts:348-362 が読めないときの 503 を確かめる。 |
| T007 | ✅ VERIFIED | src/minimo/events.ts:10 を src/operations-health.ts:25 が GET /minimo-events で返す。OperationsHealth は src/index.ts:32 で名前つきの入口として出る。 |
| T008 | ✅ VERIFIED | specs の 014・023・028・031 の spec.md の 5 行目に 036 への案内がある。docs/minimo-four-store-sync.md の 86 行目と 139-143 行目に新しい動きが書かれている。 |
| T009 | ✅ VERIFIED | PR #237 と #238 の validate は SUCCESS で、.github/workflows/ci.yml はそこで単体と Worker の試験を全部流す。自動レビュー（Greptile、Codex）は両 PR の最後の commit（fcb3c7b、fa16646）を対象にしている。 |
| T010 | 🟡 PARTIAL | 決着の読み方（`src/minimo/settle.ts`）と読み返しの基準があり、`test/minimo-settle.test.ts` と `test/minimo-outbound.test.ts` の個別の場面は通る。総当たりは使い捨てで、#237 の本文に数があるだけなので、再実行はできない（作業表に書いた）。 |
| T011 | ✅ VERIFIED | `src/minimo/inbound.ts`、`events.ts`、`docs/minimo-four-store-sync.md` がある。`test/minimo-inbound.test.ts` が、休業、定休日、日本時間の曜日、日またぎ、後から決めた休業、種類ごとに 1 回を確かめ、手書きの写しと終わった予約の確かめを足した。同時に重なるときは `taken` だけを出す（FR-014 の決まり）。 |

## 直したこと

初回は、休業日と、手書きの写し・終わった予約の組み合わせの試験が無かった。どちらも足した。コードの欠けは無かった。
