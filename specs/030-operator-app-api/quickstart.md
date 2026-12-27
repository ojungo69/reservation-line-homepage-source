# 030 確認手順

```sh
npm run typecheck
npx vitest run --config vitest.config.ts test/app-devices-migration.test.ts test/app-api-*.test.ts
npx vitest run --config vitest.worker.config.ts test/app-devices.worker.test.ts test/app-api.worker.test.ts
npm run test
```

- `app-devices-migration` と `app-devices.worker`: 表の決まりと、本物の D1 で SQL が通ること。
- `app-api.worker`: 読み取りと書き込みの全部の問い合わせと、署名の確認が、本物の実行環境で通ること。
- `app-api-auth`: 断る場面、つなぐ流れ、組を入れていない環境で 404。
- `app-api-desk`: 空きが管理画面の空きと一致、上限を超えたら失敗、休業と外の予定。
- `app-api-bookings`: 1 件と 1 人の中身、検索、いまできる操作、知らせの見込み。
- `app-api-writes`: 5 つの書き込み、断る理由、打ち切りと送り直し、途中の停止。
