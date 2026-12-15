# 検証手順

README の開発環境を用意し、ルートで次を実行する。

```sh
npm run test:unit -- test/minimo-outbound.test.ts test/minimo-sync.test.ts
npm run typecheck
```

未連携の担当者の増減、通常枠の消失、過ぎた開始時刻、複数日と中断、保留後の再一致を確認する。保留状態と検証済みの基準を保ち、既存の閉鎖と再開の条件が変わらないことを確認する。作業表の完了前に README の全体試験も実施する。
