# 管理カレンダーと Google の確認

## 時間枠と一覧

- [x] T001 [P] [US1] admin-app/src/components/calendar-v2/column.tsx と event.tsx でミニモの自動枠を識別し、他の予定や操作権限を維持する。
- [x] T002 [P] [US1] admin-app/src/components/calendar-v2/body.tsx と admin-app/src/pages/schedule.tsx でミニモを読み取り専用で一覧に示す。
- [x] T003 [P] [US1] admin-app/src/components/schedule/external-block-card.tsx の表示元・解除の取り扱いを検証する。
- [x] T004 [US2] admin-app/src/components/calendar-v2/event.tsx と search-sheet.tsx で狭小枠、複数メニュー、読み上げ、検索結果を確認する。
- [x] T005 [P] [US2] admin-app/src/components/schedule/reservation-card.tsx のメニュー表示を修正し旧画面の回帰を確認する。
- [x] T006 [P] [US3] src/google/calendar-sync.ts と test/google-calendar-sync.test.ts で通常の新規・既存・複数メニュー・長いタイトルを検証する。

## 完了条件

- [x] T008 [P] [US1] src/admin/operations.ts、src/routes/admin-api.ts と src/minimo/calendar-label.ts で日別の有効な予約にだけ許可済みの表示項目を返す。店舗制限・通信失敗・識別子の保護・非保存を test/admin-external-blocks.test.ts 等で確認。
- [x] T009 [US1] admin-app/src/types/api.ts、admin-app/src/components/calendar-v2/column.tsx、admin-app/src/components/schedule/minimo-agenda.tsx、external-block-card.tsx でミニモの氏名・メニューの有無と読み上げを検証する。
- [x] T007 admin-app の日・週・一覧をデスクトップとモバイル幅で確認し、型、回帰、ビルド、独立検証を記録する。
- [x] T010 [US1] admin-app/src/hooks/use-external-blocks.ts と admin-app/src/components/calendar-v2/use-calendar-days.ts で、表示中の日だけミニモの表示項目を直列取得する。先読み、中断、権限失効を確認する。
