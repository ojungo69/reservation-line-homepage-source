# 予約管理デモの完了タスク検証

2026-12-17 JST ／ Spec Kit `speckit-verify-tasks` ／ 範囲 `all` ／ 完了9件。ローカルの `origin/main`（1861303）と同じ HEAD から作業ツリーの差分を照合した。変更は `apple/` と当仕様のディレクトリ内に限られる。

⚠️ 実装者の先入観を避けるため、実装とは別のセッションで確認した。

## 今回実行した検証

- `apple/` で `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test` を実行。終了コード0。Swift Testing の結果は `Test run with 10 tests in 1 suite passed after 0.007 seconds.`
- 起動スクリプトの構文、既存のビルド成果物、Mac版の署名と App Sandbox を検査した。今回の検証ではアプリの起動や再ビルドを行わず、操作結果は [確認記録](evidence.md) と照合した。
- **T009 は未完了・対象外**。個人の iPhone、店舗の iPad、本部の iMac での操作は未確認。iOS シミュレータもビルドのみ。

## 集計

| 判定 | 件数 |
| --- | ---: |
| VERIFIED | 9 |
| PARTIAL (code) | 0 |
| PARTIAL (record) | 0 |
| NOT_FOUND | 0 |
| WEAK | 0 |
| SKIPPED | 0 |

## 指摘事項

なし。個別の再確認が必要な項目はなかった。

## 検証済み

各対象のファイルと差分を確認し、コードは画面からの呼び出しも追跡した。⚠️ 以下の実装評価はソースと試験結果に基づく解釈を含む。

| タスク | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | Xcode の共有スキームは iPhone・iPad・Mac の単一アプリを指定。`build_and_run.sh` は同じスキームをビルドして起動する。起動成功の記録あり。 |
| T002 | ✅ VERIFIED | `DiaryTests.swift` の5件で3役割、他店拒否、承認、重複と隣接、外部予定、日本時間での12月末から1月への移行を確認。実装前の失敗は確認記録に記載。 |
| T003 | ✅ VERIFIED | `Diary.swift` の架空データを `Board` がメモリ内で管理。保存前の店舗・権限・空き枠の検証と、失敗時に元の予約が残ることを試験で確認。 |
| T004 | ✅ VERIFIED | `DeskApp.swift` から日付移動、状態フィルター、`Agenda` と詳細へ接続。個人用は台帳で氏名を除き、一覧・詳細・読み上げで受付番号を使用。 |
| T005 | ✅ VERIFIED | `Detail.swift` は承認確認と空き枠選択を経て各操作を実行。キャンセル時は保存しない。広い日別表示は一覧と詳細を併置。 |
| T006 | ✅ VERIFIED | 本部の店舗選択、役割変更、初期化から `Board.switchTo` と `reset` を呼ぶ。`selectionFollowsScopeAndFilter` で旧選択の解除を確認。 |
| T007 | ✅ VERIFIED | `colorPairs` が明暗とも指定された文字のコントラスト比4.5以上、境界線3以上を検証。`apple/README.md` は起動、役割、配布と本番認可の違いを説明。 |
| T008 | ✅ VERIFIED | `evidence.md` の操作記録・制約・変更範囲を照合。Mac版の arm64 と x86_64、iOS 実機向けとシミュレータ向け両成果物の端末区分1・2を確認。 |
| T010 | ✅ VERIFIED | `WeekPlanner.swift` は日別と同じ台帳・絞り込みを使い、選択した日と予約を詳細へ渡す。`weeklyFilterTracksAllDaysAndOnlyCurrentShop` で7日分の予約の一致、承認、店舗切替、匿名化を確認。 |

## 判定不能

| タスク | 理由 |
| --- | --- |
| 該当なし | 対象9件すべて判定済み |
