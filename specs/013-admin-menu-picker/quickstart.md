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

期待: すべて緑。既存の選択の試験（上限、注意の文、確定で送る ID、1 グループの構造）は、期待値を変えずに緑。`git diff --name-only origin/main` に `src/`・`migrations/`・`public/`・`test/` が無い。あわせて、`QUALITY_FILES`・`TOOLCHAIN_QUALITY_FILES`（非公開の `scripts/public-source.mjs`。`admin-app/vitest.setup.ts`、`vitest.config.ts`、`knip.jsonc`、`tsconfig` 類、`.gitignore`、CI と Sonar の workflow、`.npmrc` など）が差分に無い（tasks.md T024 と同じ範囲。あれば、公開 PR のマージで非公開の Sonar と Deploy が止まる）。

## 2. 試験が基点で赤くなること（実装の前）

実装の前に、tasks.md の「Tests」の試験を書いて、基点（載せ直した main）で流す。期待する赤の理由:

- `service-pricing.test.ts`: `menuGroupOf` などが無い。
- `service-picker.test.tsx`: 見出し・`role="group"` が無い、枠に `max-h-48` が残っている、帯が無い。
- 作成パネルの試験: 基点では見出しが無い（T010 の後に緑になる。作成パネルの source は変えない）。ダイアログの試験: 見出しが無い。T010 の後も、ダイアログが `mensMenu` を渡すまでは、印のあるメニューが「メンズ」の見出しに入らない赤が残る（T015 まで）。
- 絞り込みの試験: 店舗のラベルが無い。
- `select.test.tsx`: `SelectLabel` が無い。
- 今の振る舞いを固定する試験（上限、注意の文、確定で送る ID、1 グループの構造と名前）は、前後とも緑。

## 3. 手で歩く（確認用環境。読むだけ。予約は作らない）

非公開側への採用の後、確認用環境（Cloudflare Access の後ろ）を、Claude in Chrome で、オーナーのログインのままで開く。Access のログイン画面が出たら、資格情報を入れずに止めて報告する。本番の管理画面は開かない。新しい表示は全環境で同じなので、確認用環境でそのまま見える。画面写しは、オーナーに見せる必要があるときだけ撮り、オーナーに見せるだけにして、どちらのリポジトリにも commit しない。公開 source に書く記録（tasks.md T034 を含む）には、店舗名・メニュー名・staging の URL・画面写し・非公開の run の URL を書かない（憲法 III）。

1. 予定表の空き枠から作成パネルを開く（今の予定表と新しい予定表の両方）。種類ごとの見出しが付き、見出しの順と中の順が、予約画面（確認用環境の公開ページ）のメニューの並びと同じ。メンズ向けの印のあるメニューが「メンズ」に入る。
2. 数件を選ぶ。「選択中 N件・施術 合計M分」が、一覧をスクロールしても画面の下に残る。選択を外す。上限（12 件）に近づくと、上限の案内が帯に出る（画面の操作では、上限を超える項目は選べず無効になるので、超過の警告は出ない。超過の警告は、初めから上限を超えている選択（作成パネルの再予約の既定値、ダイアログで付いているメニュー）でだけ出るので、歩きでは確かめられず、`service-picker.test.tsx`（T017）が固定する）。
3. キーボードの Tab で項目を進める。フォーカスした項目が帯に隠れない。
4. 予約の詳細から「メニューを変更」（確認用環境だけ）を開く。同じ見出しが付き、使われていないメニューが付いた予約では、そのグループの中に注意の文つきで出る。確認の前の段階までで閉じる（変更を確定しない）。使われていないメニューが付いた予約が確認用環境に無ければ、その位置の確認は「未確認（`reservation-menu-dialog.test.tsx` と `service-picker.test.tsx`（T013・T014）が代わりに固定）」と書く（メニューを無効にするのは書き込みなので、歩きでは用意しない）。
5. 予約一覧を、owner または system_admin で開き、メニューの絞り込みを開く。複数店舗のメニューが店舗のラベルの下に分かれ、ラベルは選べない。
6. コンソールにエラーが無い（`read_console_messages`）。

## 4. 配置の測定（plan の R3 の確かめ。結果は tasks.md に日付つきで書く）

Chrome のウィンドウは約 500px より狭くできない（公開 source の specs/012-admin-menu-list の T032 の記録。`resize_window` は端末の模倣ではなく、headless でも 360・375 の指定が 500 になった、2026-11-30。`resize_window` は、タブを閉じて新しいタブを開くまで反映されず、頼んだ大きさより小さく出る。2026-12-01）ので、ウィンドウの幅では測らない。幅が約 500px だと、Sheet とダイアログが広がって折り返しが減り、条件 (a)・(d) の画面数と SC-004 が楽観的な値になるため。次の方法で測る。

- 幅: Claude in Chrome の `javascript_tool` で、作成パネルの Sheet の内容とダイアログの内容の幅を 343px に絞る（`style.width`・`style.maxWidth`）。`sm:max-w-md` などの media query はウィンドウの幅で決まり、絞っても効かないので、その旨を記録する。高さ 670px は、ウィンドウを変えず、要素の高さ（`scrollHeight`）を 670 で割って、画面何枚分かを計算する。
- 手元の build（公開の PR の枝。`npm run admin:build` の出力）を chrome-devtools の `emulate`・`resize_page`（375×667 など）で開ける場合は、そちらも記録する（別の Chrome なので、オーナーの窓を戻す手順は要らない）。
- ノート PC の幅: オーナーの普段の窓（約 2164×1089。リサイズ不要）のまま、同じ表の項目（一覧の見える範囲、帯の位置、スクロール量）を測る。
- 項目の複製: `javascript_tool` で、一覧の項目（`label`）を `cloneNode` して 30 件・130 件にする。保存せず、ページを開き直せば消える（予約は作らない）。
- ウィンドウの大きさを変えたときだけ、変える前に `window.outerWidth/outerHeight` を控え（普段は 2164×1089）、終わったら、幅 +約 56px、高さ +約 103px を頼み、タブを閉じて開き直して戻し、数を確かめる。

| 確かめ | 期待 |
|---|---|
| 作成パネルで、一覧が 1 つのスクロールの中にある | 内側のスクロールの枠が無い（`max-h-48` が無い）。幅 343px に絞って、`scrollWidth` が `clientWidth` 以下（横にあふれない） |
| 30 件を選びながら下へスクロール | 帯が画面の下端に残り、一覧を過ぎると消える |
| ダイアログで、「確認」のボタンまでのスクロール量（高さ 670px で計算） | 3 画面分以内（R3 の退避の条件 a） |
| 帯が項目を隠さない（Tab） | `scroll-mb-28` で隠れない（条件 b） |
| 作成パネルで、一覧の末尾から「日付」の欄まで（高さ 670px で計算） | 3 画面分以内（条件 d） |
| 130 件で、位置が分かる | 最大のグループの高さ（隣り合う見出しの間隔。`getBoundingClientRect` の差）が、高さ 670px の 3 画面分（2010px）以内（条件 c） |

ダーク表示と、透明度を下げる設定（macOS・iOS の「透明度を下げる」）での帯の見え方は、`bg-popover` が Sheet・ダイアログの面と同じ token であること（R3 の token の対応）で足りるとして、ここでは測らず、5 のオーナーの実機の確認に回す。

条件 a〜d のどれかに当たったら、本番へ昇格せず、spec の FR-008・SC-003 と plan を先に直し、公開側で直す PR を出して採用する（tasks.md T030）。条件 e（WebKit の帯、フォーカスの隠れ、ダイアログの慣性スクロールのちらつき）は、Chrome では測れないので、昇格の関門にせず、5 のオーナーの実機の確認で決める（当たったら、公開側で直す PR を出す）。

## 5. オーナーの実機の確認（確認していなければ「未確認」と書く）

iPhone（幅 343px 付近）の作成パネル、iPad・Mac の作成パネルとダイアログ（Safari）、VoiceOver でグループの名前と、同じ本体の名前のメンズが「メンズ｜…」と読まれること、固定の帯が効くこと、フォーカスが帯に隠れないこと、ダイアログで慣性スクロールが固まらず帯がちらつかないこと（research.md R3 の条件 e）。ダーク表示と透明度を下げる設定での帯の見え方も、ここで見てもらう。昇格の条件にはしない（公開 source の specs/012-admin-menu-list の T032 と同じ）。結果は tasks.md の T031 に日付つきで書き、確認していなければ「未確認」と書く。
