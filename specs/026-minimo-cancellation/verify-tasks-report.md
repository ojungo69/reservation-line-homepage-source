# 026 取消と復元の独立検証

2026-12-16 · 対象は `origin/main` からの全差分（新規の `src/minimo/calendar-restore.ts` を含む）。実装者とは別のセッションで、完了済みの6件についてファイル、差分、定義、呼び出し元、仕様との一致を確認した。

**判定**　VERIFIED 6件。PARTIAL (code)、PARTIAL (record)、WEAK、NOT_FOUND、SKIPPED は各0件。要確認項目なし。

## 独立して実行した試験

架空データの関連5ファイルで464件すべて成功。終了コードは0。`git diff --check` も成功。

```sh
mise exec -- ./node_modules/.bin/vitest run --config vitest.config.ts --no-cache test/minimo-discovery.test.ts test/minimo-inbound.test.ts test/minimo-calendar-recovery.test.ts test/google-calendar-import.test.ts test/google-calendar-sync.test.ts
```

## タスク別の根拠

| タスク | 判定 | 仕様との照合結果（コードと試験からの判断） |
| --- | --- | --- |
| T001 | ✅ VERIFIED | `matchCurrentSchedule` は一覧と日別が食い違うと同じ予約の取消を詳細から判定する。同時刻、異なる時刻、途中再開の各試験で、再実行しても削除依頼は1件。 |
| T002 | ✅ VERIFIED | `conflictImport` は同じ予約の明示取消を `cancelImport` に渡す。他の予約の枠を保持し、別IDでは解放せず、試行時は書き込まない。 |
| T003 | ✅ VERIFIED | `retireManagedBlockLink` は削除された自動予定のリンクと旧送信を同じバッチで終了し、枠を保持する。通常の手入力予定と管理者作成枠の既存試験も成功。 |
| T004 | ✅ VERIFIED | `prepareMinimoTarget` から呼ぶ `authorize` が復元保留中の新規送信と再試行を止める。取得中に削除を受信した場合も再作成しない。 |
| T005 | ✅ VERIFIED | `applyIndexed` は削除履歴がある予約の詳細を取り直す。詳細と日別のID・担当・開始時刻が一致した確定予約だけを `restoreConfirmed` に渡し、取消なら解放し、不明なら枠を守る。 |
| T006 | ✅ VERIFIED | `minimo-calendar-recovery.test.ts` は初回応答の有無、手動削除、遅れた取消、全件照合、旧版の再送を検証。再確定後の作成は新しいIDで1回。 |

## T007 の確認資料

検証開始時に未完了のため、上の6件には含めていない。`docs/minimo-four-store-sync.md` に削除後の保留・復元・取消条件がある。全体実行記録で型検査、単体6,332件、Worker 76件、スクリプト78件、管理画面2,434件の成功と最終工程の完了を確認した。別途、ローカルD1の追加試験は最新の11件が成功。全体試験と追加試験の件数は既存記録から確認したもので、独立実行分との重複を含む。

T007 はこの独立検証後に完了。変更一式で型検査、Knip、ビルド、依存監査、配備の dry-run と上記試験が成功した。動作試験は架空データを使用した。
