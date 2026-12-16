# 024 Minimo の日時変更に関する独立検証

2026-12-16 · Spec Kit verify-tasks 1.2.0 · `--scope all` · 基点 `8fe98e1`

実装と仕様を独立したセッションで検証した。検証開始時点で完了した T001〜T008 が対象。T009 で結果を記録した。

## 検証結果

**8件すべて確認済み**。未検出、実装不足、記録不備、根拠不足、判定不能はいずれも0件。個別の指摘なし。

下表では実装と試験の照合結果を示す。

| 作業 | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | 取り込みと予約保存の呼び出し元を確認。修正前の架空データによる試験で日時変更など9件の失敗を確認した。 |
| T002 | ✅ VERIFIED (by execution) | `minimo-discovery.test.ts` が同一担当の変更、手入力との重複、確認不足、一覧の遅れ、途中再開、終了後の変更と再実行を検証する。 |
| T003 | ✅ VERIFIED | `applyIndexed` が `matchCurrentSchedule` で変更先の日別予定を照合し、同一予約の詳細を1回の試行内で再利用する。 |
| T004 | ✅ VERIFIED | `conflictImport` は確定時に自動予定・ロック・Google 更新・監査を一括処理する。監査失敗時の取り消し、再試行、相手の予定の保護と更新の重複防止を確認した。 |
| T005 | ✅ VERIFIED | 空き検索の `getClosures` が店舗・リソース別に有効な予定を除外する。準備時間、隣接、取消済み、別リソースを試験した。 |
| T006 | ✅ VERIFIED | 公開・管理の保存処理が `minimoSlotGuard` を呼ぶ。競合時の一括取り消し、同一依頼の再送、ローカル D1 での公開予約を確認した。 |
| T007 | ✅ VERIFIED | 管理と Google の日時変更でも同じ処理を使う。競合時に旧予約とロックを守り、Google で更新対象が先に変わった場合も区別する。 |
| T008 | ✅ VERIFIED | `docs/minimo-four-store-sync.md` の確認条件と保護範囲を実装に照合し、下記の検証記録を確認した。 |

## 試験の根拠

独立再実行は次の6ファイルで290件成功、終了コード0。

```sh
mise exec -- npm run test:unit -- test/minimo-discovery.test.ts test/minimo-inbound.test.ts test/admin-reschedule-reservation.test.ts test/booking-catalog-races.test.ts test/google-calendar-import.test.ts test/public-availability-booking-window.test.ts --maxWorkers=2
```

実装側のログで単体6,189件、Worker 76件、管理アプリ2,434件の成功を確認した。独立再実行分は単体の内数。両アプリの型検査・依存監査、Knip、管理アプリのビルド、Cloudflare の dry-run も確認した。管理アプリのビルドには出力サイズの警告がある。

架空データを使ったローカル検証に限る。実サービスへの反映と本番の予約状態は対象外。
