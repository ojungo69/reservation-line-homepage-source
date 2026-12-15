# 予約詳細のフォーカス復帰の作業

[仕様](spec.md) · [計画](plan.md)

## 前提

- [X] T001 `admin-app/src/pages/reservations.tsx` と `admin-app/src/components/calendar-v2/use-return-focus.ts` で詳細を開く箇所と復帰条件を調べる。

## US1 一覧へ戻る

- [X] T002 [US1] `admin-app/src/pages/reservations-search.test.tsx` で表、カード、承認待ちから起点に戻れないことを再現する。
- [X] T003 [US1] `admin-app/src/pages/reservations.tsx` に既存の復帰処理を適用する。

## US2 起点が消えた場合

- [X] T004 [US2] `admin-app/src/pages/reservations-search.test.tsx` で起点が消えた場合を試験し、`admin-app/src/pages/reservations.tsx` で検索欄を戻り先にする。

## 検証

- [X] T005 [確認手順](quickstart.md) に従って関連試験、型検査とビルドを確認する。

2026-12-15 に、修正前は追加した6件すべてでフォーカスが本文に移ることを確認した。修正後は6件を含む関連318件、管理画面の型検査とビルドが成功した。検証環境での画面確認は配備時に行う。
