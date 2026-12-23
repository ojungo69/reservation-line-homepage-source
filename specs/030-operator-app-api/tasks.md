# 030 作業一覧

- [x] T001 仕様、計画、契約、データを書く
- [x] T002 `migrations/0071_app_devices.sql` と `test/app-devices-migration.test.ts`、`test/app-devices.worker.test.ts`。移行だけの変更として先に出す
- [ ] T003 `src/app-api/proof.ts`・`auth.ts`・`devices.ts`・`routes.ts` と `test/app-api-auth.test.ts`。`src/admin/access.ts`、`src/admin/write-authorization.ts`、`src/app.ts`、`src/runtime-config.ts`、記録の伏せ字とひな型、`docs/admin-authz-matrix.md`
- [ ] T004 `src/app-api/desk.ts` と `test/app-api-desk.test.ts`
- [ ] T005 `src/app-api/bookings.ts`・`tell.ts` と `test/app-api-bookings.test.ts`
- [ ] T006 `src/app-api/writes.ts` と `test/app-api-writes.test.ts`、`test/app-api.worker.test.ts`。期限切れの掃除を `src/reservations/expiration-sweep.ts` に移す
- [ ] T007 全部の試験と、認証と書き込みの独立した審査
