# Node と npm

開発・CI の対応版は Node.js `>=24.15.0 <25` と npm `12.2.2` です。両 package.json に同じ engines / devEngines / packageManager を指定しています。root と admin-app の `.npmrc` は `engine-strict=true` のみです。

通常の install / ci は、検証した npm 9.9.4 では EBADENGINE、10.9.4 / 11.19.1 では EBADDEVENGINES で拒否されます。npm 9 の明示的な npm run までは拒否しません。force や設定上書きに対する敵対的利用者防御でもありません。npm 12 は root の承認済み allowScripts を使い、admin-app は明示的な空台帳で依存 install script を拒否します。CI の既存 --ignore-scripts は継続します。

Node 24 を用意した後、global npm を変更せずにこの checkout 用の npm を使う例です。同じ subshell 内で検証・導入コマンドを実行し、終了時に一時領域だけを削除します。

```sh
(
  set -eu
  export RUNNER_TEMP="$(mktemp -d)"
  export GITHUB_OUTPUT="$RUNNER_TEMP/outputs" GITHUB_PATH="$RUNNER_TEMP/paths"
  trap 'node .github/scripts/npm-toolchain.mjs cleanup; rm -f -- "$GITHUB_OUTPUT" "$GITHUB_PATH"; rmdir -- "$RUNNER_TEMP"' EXIT
  node .github/scripts/npm-toolchain.mjs bootstrap
  export TOOLCHAIN_DIRECTORY="$(sed -n 's/^directory=//p' "$GITHUB_OUTPUT")"
  export PATH="$(cat "$GITHUB_PATH"):$PATH"
  node .github/scripts/npm-toolchain.mjs verify
  npm ci --ignore-scripts
  npm ci --ignore-scripts --prefix admin-app
  npm run typecheck
)
```

CI も同じ standalone helper を使います。取得済み npm の lock に記録された exact version、公式 tarball URL と承認済み SHA-512 SRI を照合してから npm を実行し、PATH を公開します。cleanup はジョブ固有ディレクトリと所有記録を検証して実行します。SIGTERM と通常の失敗を試験していますが、runner の強制終了や電源断で cleanup の実行まで保証するものではありません。

この変更で @types/node 26、Wrangler compatibility_date、override や AST alias の判断を解決済みとは扱いません。Linux x64 のローカル検証と ARM64 の実 CI 証拠は別に扱います。

すべての setup-node ステップは `package-manager-cache: false` を指定し、明示的な `cache` 入力も省略します。Node 単独の Sonar / 監視ジョブも対象です。配布版に同梱された npm が helper より前に `npm config get cache` を実行すると、プロジェクトの npm 12.2.2 契約で拒否されるためです。Node バイナリを再利用する runner の tool cache は引き続き使います。

## 間接依存の固定

ルートの `package.json` には `overrides` が5件あり、`admin-app` は0件です。表の解決版は 2026-12-23 時点の `package-lock.json` に基づきます。

| 依存 | 設定範囲 | 解決版 | 固定理由と解除条件 |
| --- | --- | --- | --- |
| `esbuild` | `0.28.1` | `0.28.1` | 旧版の監査対策で追加し、承認したインストールスクリプトを1版に揃えています。旧 Vitest pool は `0.28.1`、Wrangler 4.173.1 は `0.28.2` を要求します。外すときは新たに解決される版のスクリプトを確認し、`allowScripts` を解決版に揃えます。[esbuild 0.28.2](https://github.com/evanw/esbuild/releases/tag/v0.28.2) |
| `ws` | `^8.20.1` | `8.23.1` | 元の監査指摘は `8.20.1` で修正されました。旧 Vitest pool の Miniflare は `8.21.0` を固定しているため、各 Miniflare が新しい指摘の修正版 `8.23.0` 以上を要求するまで残します。[元の advisory](https://github.com/advisories/GHSA-58qx-3vcg-4xpx) · [新しい advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) |
| `miniflare@5.20260815.0-alpha` の `undici` | `^7.28.0` | `7.30.2` | 旧 Vitest pool の Miniflare が要求する `7.29.0` を置き換えています。Wrangler 4.173.1 の Miniflare は 8 系を要求するので、版を指定して旧い方だけに効かせています。旧 pool を外したら、この上書きも外します。7 系の修正版は `7.30.1` 以上です。[advisory](https://github.com/advisories/GHSA-4w7w-5xrc-9h26) |
| `sharp` | `^0.35.5` | `0.35.5` | 旧 Vitest pool の Miniflare が要求する `0.35.2` を置き換えています。各 Miniflare の要求が修正版 `0.35.5` 以上になったら外します。[advisory](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) |
| `zod` | `^4.6.6` | `4.6.7` | 旧 Vitest pool が要求する `4.4.3` を置き換えています。pool の更新後に、`formatly`（`^4.2.0`）からの経路も含めて `4.6.6` 以上に解決されることを確認して外します。[advisory](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) |

`ws` と `undici` の設定範囲には、後から公表された advisory の対象版も含まれます。更新・解除時は親依存の要求と lockfile の全解決版を照合し、`npm run audit:root`、型検査、Worker 試験を実行します。

旧 `@cloudflare/vitest-pool-workers` は `@cloudflare/vitest-plugin` への移行が案内されています。pool の更新で旧い Miniflare の版が変わると、`undici` の上書きは効かなくなります。更新のときに版の指定も見直します。`vitest.worker.config.ts` を変える移行では、公開 PR のマージ前に、本番取り込み側で変更後の品質設定一式（epoch）を承認します。[Cloudflare の移行手順](https://developers.cloudflare.com/workers/testing/vitest-integration/migration-guides/migrate-to-vitest-plugin/)

`typescript-ast` はテストの AST 解析に使う TypeScript 6 のエイリアスです。利用箇所を移行し、型検査と AST を使うテストを確認した時点で削除します。[AST ヘルパー](../test/helpers/admin-failure-code-scan.ts)

## 依存の監査

`npm run audit:root` と `npm run audit:admin` は `.github/scripts/audit-gate.mjs` を実行します。

- **監査の範囲**: このリポジトリにコミットされた lockfile を、npm の公式レジストリに問い合わせて監査します。dev・optional・peer を含むすべての依存が対象です。`npm run audit:*` はこのリポジトリの中で実行します（外からなら `npm --prefix <checkout> run audit:root`）。ゲート本体を直接実行するときは、`node <checkout>/.github/scripts/audit-gate.mjs root`（管理画面は `admin-app`）のように対象を指定します。どのフォルダから実行しても、また親フォルダの `package.json` がこのリポジトリを workspace に含めていても、このリポジトリの lockfile を監査します。
- **設定に左右されない**: ユーザー設定、マシン全体の設定、環境変数にある npm の設定は使いません（`--userconfig=/dev/null` と、存在しないファイルを指す `--globalconfig` を指定し、`npm_config_*` と `NODE_ENV` を取り除きます）。読み込む設定ファイルは、プロジェクトの `.npmrc` と npm 本体に付属する設定だけです。プロジェクトの `.npmrc` は、引数で上書きしない設定（プロキシや証明書など）でも結果を変えられるため、レビュー済みのファイルとして扱います（今の中身は `engine-strict=true` だけです）。そのうえで、結果を変える設定（オフライン、レジストリ、lockfile の扱い、監査する依存の種類）はコマンドの引数で上書きします。npm のキャッシュには毎回新しい空のフォルダを使い、終わったら消します。古いキャッシュは advisory の深刻度を古い値のまま返すためです。
- **失敗する条件**: 例外（下の `ALLOWED_ADVISORIES`）に一致しない high または critical の advisory が 1 件でもあれば失敗します。次の場合も失敗します。
  - npm が監査を完了できなかった場合。npm のエラーの内容を表示します。
  - レポートの形が崩れている場合、件数の集計とレコードが合わない場合、パッケージの深刻度がその advisory と合わない場合。
- **守れない範囲**: 同じジョブで先に動くコード（依存パッケージのコマンド、npm の lifecycle script、ゲート自体の書き換え）からは守れません。これまでの `npm audit` と同じく、コードレビューで防ぎます。

例外を書けるのは、同じファイルの `ALLOWED_ADVISORIES` だけです。

- **項目の中身**: advisory ID、その advisory を持つパッケージ、対象（root と admin-app の一方または両方）、許す最大の深刻度、期限、理由を必ず書きます。
- **承認**: 項目の追加と延長にはオーナーの承認が必要です。
- **自動で失敗する条件**: 期限の当日以降になった項目と、監査に現れなくなった項目は失敗します。修正版が出たら依存を更新し、その項目を削除してください。

現在の例外はありません。以前の GHSA-fc5q-39xc-vjpf（picomatch `<= 4.0.7`）は 2026-11-18 に GitHub が advisory を取り下げ（withdrawn）、監査に現れなくなったため、上の規則どおり項目を削除しました。
