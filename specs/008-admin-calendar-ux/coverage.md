# 試験の対応表（T019、2026-12-01）

状態: 対応済み / 一部 / 欠け / 手動のみ。試験の場所は `test/`（サーバー）と `admin-app/src/`（画面）。画面側の主な試験: `pages/schedule-reservation-change.test.tsx`（RC）、`pages/schedule-v2.test.tsx`（V2）、`components/calendar-v2/swipe.test.ts`（SW）。サーバー側: `test/admin-reschedule-preview.test.ts`（PV）、`test/admin-reschedule-commit.test.ts`（CM）。

## API-01〜32

| 行 | 状態 | 試験 |
|---|---|---|
| 01 | 対応済み | RC「日付の移動…API を一度も呼ばない」、RC タッチの長押し、V2 のフリック、V2「広くすると…」（表示の詰まりの切り替えで POST なし） |
| 02 | 対応済み | RC 確認前の取り消しと Esc |
| 03 | 対応済み | PV 版の検証、CM 不正な版、RC preview 404 と commit 404・405・契約外で旧 reschedule へ送らない |
| 04, 05, 06, 07, 08, 09, 10, 12, 13, 14 | 対応済み | PV と CM の同じ番号の試験 |
| 11 | 一部 | PV・CM の資源をまたぐ要求の拒否。RC は preview の本体の形だけ（横へ動かしても店舗・リソースが無い）。別店舗の列へのドロップの拒否（dropAt の店舗の比較）は未 |
| 15〜32 | 対応済み | CM（15〜30）、RC（19、24、31）、`test/admin-reservation-month-counts.test.ts`（32） |

## INT-14

| 行 | 状態 | 残り |
|---|---|---|
| T01 | 一部 | iPhone Safari とホーム画面の実機 |
| T02 | 手動のみ | Android Chrome と端のスワイプ（端末なし） |
| T03 | 一部 | 縦スクロールの実機 |
| T04, T05, T06 | 一部 | iPhone・iPad・Mac の実機。Mac は実際のトラックパッド |
| T07, T08, T12, T13, T18, T19, T23, T24 | 対応済み | なし（RC、V2） |
| T09 | 一部 | RC に pointercancel・blur・画面が隠れる試験を足した。ほかの指と回転は未 |
| T10 | 一部 | RC に最小幅に満たない動きを足した。清掃込み表示差の取り消しは未 |
| T11 | 対応済み | RC に確認の二重押しを足した |
| T14 | 手動のみ | ピンチ・フォーム内スクロール・戻る |
| T15 | 一部 | VoiceOver、TalkBack、200% 拡大 |
| T16 | 一部 | 旧一覧の保存と狭い・広いの往復 |
| T17 | 一部 | RC に横へ動かした preview の本体を足した。別列へのドロップと確認画面の表示は未 |
| T20 | 一部 | 実機のキーボードと IME |
| T21, T22 | 一部 | タッチのハンドルでの端の自動スクロールと中断 |

## quickstart

42 行: 対応済み 16、一部 21、欠け 3（3.6、5.2、6.a）、手動のみ 2（1、5.4）。対応済み: 3.7、4.1、4.2、4.4、4.7〜4.11、4.13〜4.15、4.note、5.6、5.11、5.13。一部の行の残りは上の INT-14 の手動・未自動化の項と同じ（端末の確認、性能の測定、拡大、VoiceOver と TalkBack）。
