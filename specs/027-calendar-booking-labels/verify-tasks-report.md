# 027 管理カレンダーと Google 予定の独立検証

2026-12-16 · Spec Kit verify-tasks · 範囲 `all` · T001〜T006、T008〜T010 の9件

実装者とは別のセッションで検証した。再検証でも実装者から独立したセッションを推奨する。基点は `origin/main` と同じ `32e44a05db4e`。作業中の差分と新規ファイル `admin-app/src/components/schedule/minimo-agenda.tsx`、`src/admin/minimo-labels.ts` を含む。T007 のブラウザ確認と全体試験は本表の対象外。

## 実行結果

合成データで関連試験を実行した。外部通信はモックを使用した。下記の選択範囲で計716件が成功した。

| 対象 | 試験ファイル | 成功 | 終了値 |
| --- | ---: | ---: | ---: |
| 管理画面 | 9 | 484 | 0 |
| 管理APIと Google 同期 | 2 | 228 | 0 |
| 連携端末の表示情報に関する試験 | 1 | 4 | 0 |

```sh
(cd admin-app && mise exec -- ../node_modules/.bin/vitest run --config vitest.config.ts --no-cache --coverage.enabled=false --maxWorkers=2 src/components/calendar-v2/{column-focus.test.tsx,event.test.ts} src/components/schedule/{external-block-card,reservation-card,timeline-grid}.test.tsx src/pages/{schedule-v2-search,schedule-v2,schedule}.test.tsx src/hooks/use-admin-hooks.test.tsx)
mise exec -- node_modules/.bin/vitest run --config vitest.config.ts --no-cache --coverage.enabled=false --maxWorkers=2 test/{admin-external-blocks,google-calendar-sync}.test.ts
mise exec -- node_modules/.bin/vitest run --config vitest.config.ts --no-cache --coverage.enabled=false --maxWorkers=1 test/minimo-connector.test.ts -t 'private label|explicit opt-in|newer title read|matching fresh snapshot'
git diff --check HEAD
```

連携端末の試験は該当する4件を選択し、残り17件はこの検証から除外した。差分の空白検査は終了値0。

## 判定集計

| 判定 | 件数 |
| --- | ---: |
| ✅ VERIFIED | 9 |
| 🔍 PARTIAL (code) | 0 |
| 🔍 PARTIAL (record) | 0 |
| ⚠️ WEAK | 0 |
| ❌ NOT_FOUND | 0 |
| ⏭️ SKIPPED | 0 |

## 指摘項目

該当なし。

## 確認済み

各ファイルの存在、差分、呼び出し、試験結果に基づく仕様上の判断（⚠️ Interpretive）。管理画面のパスは `admin-app/src` からの相対位置。

| タスク | 判定 | 根拠 |
| --- | --- | --- |
| T001 | ✅ VERIFIED | `components/calendar-v2/column.tsx` で予約元を判別し、`event.tsx` で操作のないミニモ枠と読み上げ名を描く。`column-focus.test.tsx` で同時刻の Google 予定の並列表示と表示切り替えを確認した。 |
| T002 | ✅ VERIFIED | `components/calendar-v2/body.tsx` と `pages/schedule.tsx` から `renderMinimoAgenda` を呼び出す。対象日・店舗の有効なミニモ予定を重複なく並べ、編集操作を付けない。店舗変更、日またぎ、通常予約への復帰、旧週表示も試験した。 |
| T003 | ✅ VERIFIED | `components/schedule/timeline-column.tsx` が `external-block-card.tsx` を使用する。解除できるのは権限を持つ利用者の手動枠だけ。自動枠のクリックで解除処理が呼ばれず、Google 予定のタイトルで予約元が変わらないことを確認した。 |
| T004 | ✅ VERIFIED | `components/calendar-v2/event.tsx` が幅と高さに応じて表示を調整する。幅95px・高さ24pxで確定、承認待ち、来店中、完了を `eventLines` に渡し、全状態で氏名とメニューを再確認した。`search-sheet.tsx` の検索結果と読み上げでも複数メニューの順序を保つ。 |
| T005 | ✅ VERIFIED | `components/schedule/reservation-card.tsx` で短い予約にも氏名・メニューを別の要素で出す。`reservation-card.test.tsx` でメニューの順序と読み上げ、`timeline-grid.test.tsx` で同時刻と隣接枠の配置を確認した。 |
| T006 | ✅ VERIFIED | `src/google/calendar-sync.ts` は氏名と区切りの長さを確保し、予約時の表示順でメニューを連結する。`test/google-calendar-sync.test.ts` で新規・既存、メンズ区分、240コードポイントの境界、連絡先に見える氏名の除去、非公開、参加者なしを確認した。予約時の記録がない旧予約では同店舗の現行名だけを補う。 |
| T008 | ✅ VERIFIED | `src/routes/admin-api.ts`、`src/admin/operations.ts`、`src/admin/minimo-labels.ts` の順に日別の有効な対象を限定し、照会前後で権限と予約を再照合する。`src/minimo/calendar-label.ts` は端末の一時情報から表示できる項目だけを返す。担当店舗外、連携停止、照会中の変更、取得失敗、識別子の除外、非保存を合成試験で確認した。 |
| T009 | ✅ VERIFIED | `types/api.ts` の任意項目を `components/calendar-v2/column.tsx`、`components/schedule/minimo-agenda.tsx`、`external-block-card.tsx` で使用する。氏名とメニュー、片方のみ、両方なし、狭い枠、読み上げを確認した。手動、Google、取消済みの予定に追加情報は出ない。 |
| T010 | ✅ VERIFIED | `hooks/use-external-blocks.ts` と `components/calendar-v2/use-calendar-days.ts` で表示中の日の有効なミニモ予定にだけ追加照会する。日別の基本照会は並列、追加照会は直列。先読み、中断、待ち時間、再取得時のエラー処理を確認した。 |

## 再検証の記録

- 初回に指摘した T004 は、状態名の短縮と枠内の配分変更により、再現条件で氏名とメニューが両方残るようになった。表示領域がさらに小さい場合は状態や予約元を優先し、読み上げで全文を確認できる。
- T010 は、一度表示した後に再読込に失敗すると前回の氏名とメニューが残る問題を修正後に再確認した。`useCalendarDays` と `useExternalBlocks` の取得結果を `renderMinimoAgenda` で描画し、基本照会・追加照会それぞれの 401、403、500、通信失敗を新旧の画面で確認した。合成データの16通りすべてで、失敗時には予約元を残して氏名とメニューが消え、次の成功時に両方が戻った。再試行中に照会を中断しても、古い氏名とメニューは戻らなかった。

## 評価できなかった項目

対象9件のうち判定不能な項目はない。

## T007 の統合確認

独立した検証の後、単体 6,355 件、Worker 76 件、CI 補助 78 件、管理アプリ 2,492 件、型検査、Knip、依存監査、ビルド、配備の dry-run に合格した。

ローカルで架空の予約を使い、1320×880 と 390×844 のブラウザ表示を確認した。日・週・一覧・検索結果のメニュー、短時間枠、同時刻の自動予定と手入力、詳細を閉じたときのフォーカス復帰を確認した。小さな枠は省略を許し、読み上げや一覧で全文を確認できる。旧画面の日・週でもミニモの予定を識別できた。アプリのコンソールエラーは0件。端末実機と支援技術での操作は未確認。

一覧で通常予約の最後より早いミニモ予約が続く例を確認し、日別一覧に件数付きの見出しと区切りを加えた。新旧画面の一覧で見出し、対象2件、メニューの一部だけ届いた場合を確認した。両ページの343件で、絞り込みや詳細からの復帰も再確認した。

別途、同一店舗の7日分を同時に要求し、合成の連携端末から最初の応答を遅らせた。基本照会は7件並列、追加照会は1件ずつとなり、7件すべてに対応する情報を表示した。端末が応答しない場合、先読みの場合、権限失効時と再取得で予約が消えた場合も確認した。
