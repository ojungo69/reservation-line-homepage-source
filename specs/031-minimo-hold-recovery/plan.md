# 計画

2026-12-24 · [仕様](spec.md)

- **判定を 1 つにする**: `src/admin/minimo-sync.ts` の `recoveredDayState` と `retainedOwnership` を `src/minimo/settle.ts` に移し、手動の照合と自動の決着の両方が使う。手動の照合の動きは変えない。
- **決着**: `updateAvailability`（`src/minimo/sync.ts`）が `pending` の行を見たところで行う。`apply` で 3 分以上たっていれば、判定して `fencedBatch` で行と記録を書き、その状態で続ける。書く条件に `status = 'pending'` と読んだ時の `updated_at` を入れ、1 行も変わらなければ何もせずに `minimo_write_review_required`。
- **読み返し**: `writeAvailabilityPlan` の最後の条件を 2 つに分ける。ミニモが計画と違えば `minimo_write_unverified`。同じなら保存し、手元が変わっていたら保存の後に `minimo_local_changed`。
- **やり直し**: `addPriorityResult` の「やり直す」に `minimo_write_unverified` と `minimo_write_review_required` を足す。`src/queue/minimo-close.ts` の待ち時間（15・30・60・120 秒）は変えない。
- **内部の入口**: `src/minimo/health.ts` に読むだけの照会を置き、`src/operations-health.ts` の入口に経路を足す。`/job-health` の答えは変えない（読む側が中身を厳しく確かめるため）。
- **順番**: US2 を先の PR、US1 を後の PR にする。US1 は「不確かな書き込みの後は人を待つ」を変えるため。
- **移行**: 要らない。前の版に戻しても、行の形は同じ。
