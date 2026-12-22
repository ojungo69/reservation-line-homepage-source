# Implementation Plan — Apple端末の社内予約デモ

## Summary
同じSwiftUIアプリで日別の予約表と詳細を提供する。狭い画面は一覧と詳細シート、広い画面は並列表示。試用者メニューで個人、店舗、本部の想定を切り替える。

## Technical Context
Swift 6、iOS/iPadOS 17以降とmacOS 14以降。Xcodeのマルチプラットフォームターゲット。外部ライブラリなし。Foundationで日付、予約台帳と操作結果を扱い、Swift Package Managerで境界を単体試験する。実行中のデータは1プロセス内だけに置く。

## Constitution Check
I 既存画面、Worker、配備は変更しない。II Spec Kitで計画してから作る。III 共有sourceの最新基点のローカル別作業ツリーのみ。IV 本物の情報や接続先、外部送信を持たない。V DB変更なし。VI ユニット試験、ビルドとUIの実操作を記録し実機は区別する。VII 仮の区分を台帳の操作でも検証する。実際の認証・認可・予約更新は対象外。VIII DESIGN.mdの色を基にコントラストを確認し、標準操作と読み上げを保つ。

## Project Structure
- specs/029-apple-prototype/ に仕様、調査、設計、試験手順と証拠。
- apple/ReservationDesk.xcodeproj は単一アプリ。apple/ReservationDesk/Core に業務ルール、他のSwiftファイルに画面。apple/Tests はルール試験。apple/script に起動手順。
- アプリ実行時に役割や日付が変われば無効な選択を消し、保存時にも台帳で再検証する。日本時間のサンプル1日につき1席、30分刻みで10〜19時。試作の日時は過去・未来の操作練習が可能。

## Complexity Tracking
外部インターフェースは追加しない。Swiftパッケージは同一ソースの試験だけに使用する。試作品を既存WebのCI・配備へ組み込まない。

## 広い画面の追加検討
横幅1000pt以上で標準の文字サイズなら DESIGN.md の週表示を初期選択とし、一覧と詳細を並べる日別表示にも切り替えられるようにする。週表示の予約は詳細シートで確認する。大きな文字や狭い画面では一覧を優先する。
