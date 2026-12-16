# 028 予約直後の優先閉鎖　独立検証

2026-12-16 JST。実装者と別のセッションでの確認を推奨する手順に従い、独立して検証した。

対象は `origin/main` の `749729ee6e01a274bd576c82a02fe1a460658121` からの全差分（未コミット・未追跡を含む）。T001〜T010 の10件が対象。T011 の全体検証、T012 の本番有効化は対象外。

## 実行結果

- `mise exec -- npm run typecheck` は終了コード0。
- `mise exec -- npm run test:unit -- --no-cache test/minimo-priority-flow.test.ts test/minimo-priority-queue.test.ts test/minimo-priority.test.ts test/minimo-outbound.test.ts test/minimo-sync.test.ts test/app.test.ts test/admin-reservations.test.ts test/minimo-cadence.test.ts test/minimo-connector.test.ts` は終了コード0。9ファイル、346件成功。実装と試験の計18ファイルは実行前後で SHA-256 が一致した。
- 作業ツリーを変えずに Vitest のメモリ上で、公開申込の競合や端末経由の再配送と後続の定期巡回も確認した。最終版では承認待ちの期限、送信前後のDBの一時停止、記録の復元など独自の8ケースがすべて成功した。実データ・実端末・外部サービスは使っていない。
- 別のローカル Workers と D1 による試験は、実装と実行記録を確認した。初回の27件はすべて成功。4店舗で計24枠を閉鎖し、再配送による追加書き込みは0件。この試験は独立再実行の件数に含めていない。

## 判定

VERIFIED 10件。PARTIAL (code)、PARTIAL (record)、WEAK、NOT_FOUND、SKIPPED は各0件。未解決の指摘、評価不能な項目ともになし。

各行で参照先の存在と差分、定義、実際の呼び出し元を確認した。文書と試験は呼び出し元の確認対象外。

| 項目 | 判定 | ⚠️ Interpretive 判断の根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | `spec.md` の FR-001〜007 と `contracts/queue.md` に発行条件、配送内容、期限、凍結時の扱いがある。 |
| T002 | ✅ VERIFIED | `plan.md` と `data-model.md` が排他、期限、所有、試験環境からの段階配備を定める。 |
| T003 | ✅ VERIFIED | `test/app.test.ts` と `test/admin-reservations.test.ts` が申込・管理登録と再送時の送信数を比較。競合や不正入力では発行しない。 |
| T004 | ✅ VERIFIED | `src/index.ts` のキュー処理が `src/queue/minimo-close.ts` で優先分を分離し、受領・再試行を個別に処理。混在、凍結、期限、ログを `test/minimo-priority-queue.test.ts` で確認した。 |
| T005 | ✅ VERIFIED | `src/routes/public.ts` と `admin-api.ts` から `types.ts` の対象IDを `shared.ts` の `scheduleQueueKicks` に渡す。承認時のワークフロー有無も確認した。 |
| T006 | ✅ VERIFIED | `src/minimo/outbound.ts` の `planOutboundDay` を同期処理が利用。対象の予約と担当者に絞り、既存の所有を維持し、優先処理で再開しないことを `test/minimo-outbound.test.ts` が確認する。 |
| T007 | ✅ VERIFIED | `test/minimo-priority.test.ts` で初回配送、重複、保留、別店舗との競合、制限、応答不明を再現した。 |
| T008 | ✅ VERIFIED | `src/minimo/sync.ts` の `runMinimoPriority` は `priority.ts` で最新の対象日をまとめ、通常と同じ排他、接続確認、送信前後の照合を使う。定期巡回の進捗は保持する。 |
| T009 | ✅ VERIFIED | `src/routes/admin-api.ts` の日時・メニュー変更を管理API試験と照合した。確認・再送時の発行なし、配送前の取消と移動は最新状態で判断する。 |
| T010 | ✅ VERIFIED | `test/minimo-priority-flow.test.ts` で保存後に Worker のキューから `createDevice` を経由し、事前に2回読み取り、1回の書き込み後に再照合したことを確認。`test/minimo-priority.test.ts` で重複時の追加書込0件と定期巡回の継続を確認した。 |

## 再検証

初回に、最終読取中に承認期限が切れても枠が閉じる問題と、送信前にDBが一時停止すると再試行できない問題を再現した。修正後は期限切れでの書込0件、一時停止解消後の再配送で書込1件を確認した。送信前の復元処理が一度失敗した場合も同じ結果になった。未登録の日、保留中の日、現地で編集された日の復元を確認した。処理権が別の実行に移った場合は保留記録に触れない。送信後に照合結果を保存できない場合は保留を維持し、再送しない。DBの停止が復元の上限3回を超える場合も保留を維持し、手動確認に委ねる。

## T011 全体検証

単体6,444件、Worker 76件、CI補助78件、管理アプリ2,492件の計9,090件、型検査、Knip、ビルド、依存監査と配備 dry-run に合格しました。 配備前の差分確認では既存のキューを使用し、管理画面や設定に変更がないことを確認した。T012 の本番有効化は受信処理の先行配備後に行う。
