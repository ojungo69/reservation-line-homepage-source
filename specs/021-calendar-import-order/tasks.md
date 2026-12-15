# 定期取り込みの作業

[仕様](spec.md) · [計画](plan.md)

## 前提

- [X] T001 `src/index.ts` と `src/google/import-sync.ts` の登録、取得、別経路の呼び出しと時間制限を確認する。

## US1 登録の完了を待つ

- [X] T002 [US1] `test/sentry-hookup-scheduled.test.ts` に、登録を遅らせて同じ回で取り込めるかを示す試験を加える。
- [X] T003 [US1] `src/index.ts` の保守経路で、登録と準備を並走させ、取り込みの開始順を保証する。

## US2 失敗時と時間配分

- [X] T004 [US2] `test/sentry-hookup-scheduled.test.ts` で失敗と時間切れの時の続行、登録待ちがほかの処理や取り込み時間の確保を妨げないことを検証する。
- [X] T005 [P] [US2] `test/cron-watchdog.test.ts` に合計時間の上限を固定し、`src/cron-watchdog.ts` の説明を合わせる。

## 確認

- [X] T006 [quickstart.md](quickstart.md) の関連試験と README の確認を実行し、[確認記録](verify-tasks-report.md) に残す。
