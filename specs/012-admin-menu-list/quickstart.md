# Quickstart: 管理画面のメニュー一覧で使っていないメニューを隠し、並びを予約画面と同じにする

## 前提

- Node 24・npm 12.2.2。同じコマンドの中で先に `nvm use 24` を実行する。
- 依存は CI と同じ形で入れる: `npm ci --ignore-scripts` と `npm ci --ignore-scripts --prefix admin-app`。

## 自動の確認

```bash
nvm use 24 >/dev/null && npm run test:unit -- test/admin-settings-service-order.test.ts test/design-tokens-parity.test.ts
nvm use 24 >/dev/null && npm run test:unit && npm run test:worker && npm run typecheck && npm run knip
nvm use 24 >/dev/null && npm run admin:test && npm run admin:typecheck && npm run admin:build
git diff --check
```

期待する結果:

- `test/admin-settings-service-order.test.ts`: 店舗ごとに、管理画面の設定の有効なメニューの ID の列と、予約画面の ID の列が一致する。店舗の ID が先頭の鍵。無効のメニューが同じ並びの位置に入る。予約画面の ID の列は固定の期待の列と一致する。
- `admin-app` の試験: メニュー一覧が既定で有効だけを出し、「無効のメニューも表示（N件）」で無効も出す。0 件でも操作は出る。有効が 0 件のときの空の状態の文。店舗を切り替えても選びが残り、件数だけが変わる。無効化・削除・読み込み直しで行が消えると、パネルが閉じ、フォーカスが「無効のメニューも表示」にある。利用者が閉じたときは、開いた行へ戻る。切り替えると、`role="status"` に結果が出る。予約一覧の絞り込みは、有効＋選択中の無効だけ。削除の確認の文。作成パネルの選択はサーバーの順のまま。
- `test/design-tokens-parity.test.ts` が通る（生の色が無い）。
- 予約画面の並びの既存の試験（`test/booking-catalog-races.test.ts`、`public-reservation` の dom の試験）が、変更なしで通る。

## 手で確かめること（非公開側への採用の後、確認用環境）

読むだけで歩く。架空の店舗・メニューだけを使い、メニューの追加・無効化・削除・予約の作成はしない（無効のメニューが無い店舗では、手順 2 の件数 0 を確かめる）。本番の管理画面は開かない。

1. 管理画面の「メニュー」を開く。無効のメニューが並ばず、「無効のメニューも表示（N件）」が出る。並びが予約画面と同じ（脱毛が先頭、フェイシャル、マッサージ、ネイル・フットケア、その他の順）。
2. 「無効のメニューも表示」を選ぶと、無効のメニューが「無効」の印付きで、同じ並びの中に入る。もう一度選ぶと隠れる。Tab と Space で操作できる。
3. 店舗を切り替えても、選びは残り、件数がその店舗の分に変わる。
4. メニューの行を開き、閉じた後で、フォーカスが開いた行に戻る（新しい振る舞い。今は body に落ちる）。
5. 「予約一覧」を開き、メニューの絞り込みに、有効なメニューだけが予約画面と同じ順で出る。
6. 予定表の空き枠から予約の作成パネルを開き（作成はしない）、メニューの選択が予約画面と同じ順で出る。
7. メニューの画面の main の幅を約 343px に絞り（Chrome のウィンドウは約 500px より狭くできない。Claude in Chrome の `javascript_tool` で幅を指定する。media query は効かない）、道具の並びが折り返し、横にあふれない。できなければ「未確認」と書き、オーナーの iPhone の確認に回す。
8. 画面のコンソールにエラーが無い。

無効化・削除の後にフォーカスが「無効のメニューも表示」へ移る確認は、本番に影響しない確認用環境のメニューで、オーナーが行うか、自動の試験（`menu-focus.test.tsx`）で代える。実機（iPhone・iPad）の見え方と、VoiceOver の読み上げは、オーナーの確認とする（確認していなければ「未確認」と tasks.md に書く）。
