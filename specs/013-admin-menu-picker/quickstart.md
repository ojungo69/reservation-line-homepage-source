# Quickstart: 管理画面のメニューの選択（種類ごとのグループ）の確かめ方

基点: 公開 #127（公開 source の specs/011-reservation-menu-change の PR-B）と公開 #128（公開 source の specs/012-admin-menu-list）が入った後の公開 main に載せ直した枝。node と npm は、同じコマンドの中で先に `nvm use 24` を実行する（例: `nvm use 24 >/dev/null && npm run admin:test`）。

## 1. 自動の確かめ

```bash
git diff --check
npm run admin:typecheck
npm run admin:test
npm run admin:build        # build の出力を commit しない
npm run test:unit          # test/design-tokens-parity.test.ts を含む
npm run typecheck          # 型の定義が無ければ先に npm run cf:types
npm run knip
```

1 つのファイルだけを流すとき: `cd admin-app && npx vitest run src/lib/service-pricing.test.ts`。

期待: すべて緑。既存の選択の試験（上限、注意の文、確定で送る ID、1 グループの構造）は、期待値を変えずに緑。`git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/`、メニュー一覧の画面（`admin-app/src/pages/menu.tsx`、`admin-app/src/components/menu/`。FR-013）が無い。あわせて、`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`（非公開の `scripts/public-source.mjs`。`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）が差分に無い（tasks.md T024 と同じ範囲。あれば、公開 PR のマージで非公開の Sonar と Deploy が止まる）。

## 2. 試験が基点で赤くなること（実装の前）

実装の前に、tasks.md の「Tests」の試験を書いて、基点（載せ直した main）で流す。期待する赤の理由:

- `service-pricing.test.ts`: `menuGroupOf` などが無い。
- `service-picker.test.tsx`: `grouped` を渡しても、見出し・`role="group"` が無く、枠が `max-h-48` のまま。
- 作成パネルとダイアログの試験: 見出しが無い。T010 の後も、作成パネルは T011、ダイアログは T015 で `grouped` を渡すまで、見出しが無いまま。
- 絞り込みの試験: 店舗のラベルが無い。
- `select.test.tsx`: `SelectLabel` が無い。
- 今の振る舞いを固定する試験（上限、注意の文、確定で送る ID、1 グループの構造と名前、`grouped` を渡さない出力）は、前後とも緑。

## 3. 手で歩く（確認用環境。読むだけ。予約は作らない）

非公開側への採用の後、確認用環境（Cloudflare Access の後ろ）を、Claude in Chrome で、オーナーのログインのままで開く。Access のログイン画面が出たら、資格情報を入れずに止めて報告する。本番の管理画面は開かない。新しい表示は全環境で同じなので、確認用環境でそのまま見える。画面写しは、オーナーに見せる必要があるときだけ撮り、オーナーに見せるだけにして、どちらのリポジトリにも commit しない。公開 source に書く記録（tasks.md T034 を含む）には、店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL を書かない（憲法 III）。

1. 予定表の空き枠から作成パネルを開く（今の予定表と新しい予定表の両方）。種類ごとの見出しが付き、見出しの順と中の順が、予約画面（確認用環境の公開ページ）のメニューの並びと同じ。メンズ向けの印のあるメニューが「メンズ」に入る。
2. 数件を選ぶ。枠の中をスクロールしても、「選択中 N件・施術 合計M分」が枠のすぐ下に見える。選択を外す。上限（12 件）に近づくと、上限の案内が出る（画面の操作では、上限を超える項目は選べず無効になるので、超過の警告は出ない。超過の警告は、初めから上限を超えている選択（作成パネルの再予約の既定値、ダイアログで付いているメニュー）でだけ出るので、歩きでは確かめられず、`service-picker.test.tsx` の既存の試験が固定する）。
3. 予約の詳細から「メニューを変更」（公開 source の specs/011-reservation-menu-change の切り替えの後ろ。PR-C から本番でも出るが、歩いて確かめるのは確認用環境だけ。承認待ちか確定の予約にだけ、このボタンが出る）を開く。同じ見出しが付き、使われていないメニューが付いた予約では、そのグループの中に注意の文つきで出る。確認の前の段階までで閉じる（変更を確定しない）。使われていないメニューが付いた予約が確認用環境に無ければ、その位置の確認は「未確認（`reservation-menu-dialog.test.tsx` と `service-picker.test.tsx`（T013・T014）が代わりに固定）」と書く（メニューを無効にするのは書き込みなので、歩きでは用意しない）。
4. 予約一覧を、owner または system_admin で開き、メニューの絞り込みを開く。複数店舗のメニューが店舗のラベルの下に分かれ、ラベルは選べない。
5. コンソールにエラーが無い（`read_console_messages`）。

## 4. 配置の測定（SC-003 の P1〜P3。マージの前の受け入れ。結果は tasks.md の T035 と PR の本文に日付つきで書く）

式は research.md R3 の「測り方」に 1 か所だけ書き、ここでは参照する。

- 何で測るか: 手元の build（公開の PR の枝。`npm run admin:build` の出力）を、開発用の seed（`seeds/dev.sql`。架空のデータ）で開く。手元の mode（`ENVIRONMENT=local`）は、`/api/admin/me` と画面の読み込みだけが Cloudflare Access の認証を飛ばし（メニュー変更の切り替えはオン）、ほかの管理の API は身元が無いと 403 を返す。リポジトリには手元の身元の仕組みが無いので、tasks.md の T035 のとおり、使い捨ての作業場所でだけ `src/admin/access.ts` を手元用に変えて測り、その変更は残さない。
- 画面: chrome-devtools の `emulate` で幅 343px・高さ 670px。
- 店舗: 有効なメニューが最も多い店舗（46 件・6 グループ）と、28 件の店舗。ダイアログは、その店舗の、状態が `pending_approval` か `confirmed` の予約で開く（完了・キャンセルの予約では「メニューを変更」が出ない）。seed に無ければ、手元の D1 にだけ作る（架空のデータ）。

| 確かめ | 期待 |
|---|---|
| P1: 作成パネルで、メニューの欄の名前（`legend`）の上端から「日付」の欄の上端まで | 670px 以下（両方の店舗） |
| P2: ダイアログで、`DialogTitle` の上端から「確認」のボタンの上端まで | 670px 以下（両方の店舗） |
| P3: 作成パネルで、メニューの欄の名前を画面の上端に置いて、全部見える項目 | 8 行以上（両方の店舗） |
| 作成パネルとダイアログの横のあふれ（SC-004） | `scrollWidth` が `clientWidth` 以下 |
| 予約一覧の絞り込み（owner。US4） | 店舗のラベルが、メニューの並びでの最初の登場順に出て、選べず（ArrowDown と先頭の文字の入力で飛ばされる）、同じ名前のメニューが店舗ごとに分かれ、横にあふれない |

満たさなければ、マージの前に直して測り直す（tasks.md T035）。

確認用環境では、同じ 3 つの数を、オーナーの普段の窓のまま参考に控える（関門ではない。tasks.md T030）。枠の高さは画面の高さで決まるので、測った画面の大きさを添える。

## 5. オーナーの実機の確認（確認していなければ「未確認」と書く）

iPhone（幅 343px 付近）の作成パネル、iPad・Mac の作成パネルとダイアログ（Safari）で、見出しとグループが読めること、枠の中をスクロールしても件数と合計が枠のすぐ下に見えること、VoiceOver でグループの名前と、同じ本体の名前のメンズが「メンズ｜…」と読まれること、枠の中と、パネル・ダイアログのスクロールが、指で固まらず、ちらつかないこと（research.md R10）。昇格の条件にはしない（公開 source の specs/012-admin-menu-list の T032 と同じ）。結果は tasks.md の T031 に日付つきで書き、確認していなければ「未確認」と書く。Android と、PC のブラウザのうち Chrome（tasks.md の T029・T035）とオーナーの Mac の Safari 以外は、確認していないので「未確認」と書く（対応しているとは書かない。憲法 VI）。
