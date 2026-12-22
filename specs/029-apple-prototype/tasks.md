# Apple端末向け試作の作業

## Phase 1 準備
- [X] T001 apple/ReservationDesk.xcodeproj と apple/script/build_and_run.sh を用意する。FR-001
## Phase 2 台帳
- [X] T002 [P] apple/Tests で、個人・店舗・本部の範囲、重複・隣接、月境界と状態遷移を先に試験にする。FR-002〜004
- [X] T003 apple/ReservationDesk/Core で架空の予約だけを扱う台帳を実装して試験を通す。FR-001〜004
## Phase 3 個人端末
- [X] T004 [US1] apple/ReservationDesk に日付選択、絞り込み、予約と外部予定の一覧、個人用の詳細を実装する。FR-002、003
## Phase 4 店舗の受付
- [X] T005 [US2] apple/ReservationDesk に確定の確認、追加と空き時間への移動、広い画面の詳細を実装する。FR-004
## Phase 5 本部
- [X] T006 [US3] apple/ReservationDesk で店舗切替・試用者切替と初期化時に不適切な選択を解除する。FR-003、006
## Phase 6 検証
- [X] T007 apple/Tests で明暗配色の対比を検証し、apple/README.md に起動手順と権限・配布の条件を記録する。FR-005、006
- [X] T008 specs/029-apple-prototype/evidence.md に各対象のビルド、操作結果、検証限界と既存システムの差分確認を記録する。FR-001〜006
- [ ] T009 オーナーの実機で個人iPhone、店舗iPad、本部iMacの操作を確認し specs/029-apple-prototype/evidence.md へ記録する。2026-12-17 配布前のため別途実施。

## Dependencies
T001 と T002 は並行可能。T003 後に T004〜T006 を順に組み立て、T007、T008 で検証する。実機の T009 は試作の提出範囲外。

## Phase 7 広い画面
- [X] T010 [US3] apple/ReservationDesk/WeekPlanner.swift を追加し、広い画面の週表示から日別と同じ予約を確認できるようにする。FR-002、005
