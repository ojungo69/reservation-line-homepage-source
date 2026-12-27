# 030 作業一覧

- [x] T001 仕様、計画、契約、データを書く
- [x] T002 `migrations/0071_app_devices.sql` と `test/app-devices-migration.test.ts`、`test/app-devices.worker.test.ts`。移行だけの変更として先に出す
- [x] T003 `src/app-api/proof.ts`・`auth.ts`・`devices.ts`・`routes.ts` と `test/app-api-auth.test.ts`。`src/admin/access.ts`、`src/admin/write-authorization.ts`、`src/app.ts`、`src/runtime-config.ts`、記録の伏せ字とひな型、`docs/admin-authz-matrix.md`
- [x] T004 `src/app-api/desk.ts` と `test/app-api-desk.test.ts`
- [x] T005 `src/app-api/bookings.ts`・`tell.ts` と `test/app-api-bookings.test.ts`
- [x] T006 `src/app-api/writes.ts` と `test/app-api-writes.test.ts`、`test/app-api.worker.test.ts`。期限切れの掃除を `src/reservations/expiration-sweep.ts` に移す
- [x] T007 全部の試験と、認証と書き込みの独立した審査。経路の一覧と組を固定する試験（`test/app-api-routes.test.ts`）
- [x] T008 本番に、読む組（`read`）を入れる。どの環境でどの経路が開くかを固定する試験（`test/app-api-routes.test.ts`）。切ってある組の操作は `can` に入れず、予定の `alerts` で、組ごとに「まだ Web で」「通知はまだ来ない」と伝える
