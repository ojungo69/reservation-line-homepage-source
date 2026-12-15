# 検証

1. リポジトリのルートで `npm ci --ignore-scripts --prefix admin-app` を実行する。
2. `npm --prefix admin-app run test -- src/pages/reservations` と `npm run admin:typecheck`、`npm run admin:build` を実行する。
3. 検証環境の予約管理で表、カード、承認待ちから予約詳細を開き、Esc と「閉じる」で戻り先を確認する。幅を変えて元の項目がなくなった場合は、検索欄へ戻ることも確認する。
