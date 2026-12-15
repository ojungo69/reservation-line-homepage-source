# 検証

1. ルートで `npm ci --ignore-scripts` を実行する。
2. `npm run test:unit -- test/sentry-hookup-scheduled.test.ts test/cron-watchdog.test.ts` で登録前の取得、失敗時の続行、無効時の停止、時間配分を確認する。
3. README の開発時の確認を実行する。実際の通知やカレンダーへの書き込みは行わない。
