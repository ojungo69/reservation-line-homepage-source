# Research: 管理画面のメニュー一覧で使っていないメニューを隠し、並びを予約画面と同じにする

調査基点: `8660f71`（公開 source の main）。行番号は、この基点で確かめた値。

## R1. 並びの SQL を 1 か所にそろえる

- **Decision**: 新しいファイル `src/reservations/service-order.ts` に、`store_id` の後の並びの鍵（メンズ向けの印と名前の頭の種類の順位 → ID の末尾の順位 → 名前）を、SQL の断片の文字列の定数 1 つとして置く。`src/reservations/public-options.ts` の `fetchCatalogFromD1`（574 行〜）の services の問い合わせ（`ORDER BY` は 607〜652 行）は `ORDER BY store_id ASC, ${定数}`、`src/admin/operations.ts` の `getAdminSettingsSnapshot`（1672 行〜）の services の問い合わせ（1775〜1776 行）も同じ形にする。店舗の ID が先頭の鍵であることは、どちらも同じ（今の管理画面の `store_id ASC, name ASC` の先頭と同じ）。今の SQL の中のコメント（メンズ向けの印を名前の種類より先に調べる理由）は、定数と一緒に移す。
- **Rationale**: 規則の写しを別に持たない（FR-011）。予約画面が正で、管理画面が従う。片方だけを直すと食い違うので、同じ定数を使う形にして、試験で食い違いを見つけられるようにする（R9）。`operations.ts` は今も `../reservations/` の部品を取り込んでいる（`RESERVATION_INTERVAL_MINUTES`）ので、向きの問題は無い。定数は、列名（`mens_menu`・`name`・`id`）だけを使い、どちらの SELECT でも同じ表 `services` から読むので、そのまま使える。
- **並びの変更の影響を受ける所（2026-12-06 に確かめた）**:
  - Worker: `getAdminSettingsSnapshot` の呼び出しは `src/routes/admin-api.ts` の設定の経路の 2 か所（staff 用と、owner・system_admin 用）だけ。staff 用は店舗で絞るだけで順を保つ。順に依存する Worker 側の処理は無い。
  - 管理画面: 設定の `services` を読むのは、`useServiceList`（メニュー一覧、詳細パネルと追加ダイアログへ渡す `allServices`）、予約一覧の絞り込み（R6）、予約作成パネルの `storeServices`（R8）。`allServices` から作る詳細パネルと追加ダイアログのカテゴリの候補・組み合わせ割引の候補（`prefixCandidates`・`categoryCandidates`。`admin-app/src/lib/service-pricing.ts`）は、メニューの出現順の重複を除いたものなので、この変更で、候補の並びも予約画面の種類の順（脱毛が先頭）になる。意図した変化で、画面側では並べ替えない（FR-012）。既存の試験（`service-pricing.test.ts` の「出現順 dedup」。並べ替えると赤になる並びで固定済み）が、入力の順のまま出すことを守っているので、試験は足さない（このファイルは非公開側の overlay で、変えると採用の手間が増える）。
- **Alternatives considered**:
  - 画面側で並べ替える（`menu.tsx`・`reservations.tsx`・作成パネルで別々に。写しが 3 つ以上になり、規則を TypeScript と SQL の二重に持つので不採用）。
  - 管理画面の SQL に CASE の式を貼り写す（写しになるので不採用）。
  - 並びを DB の列（`sort_order`）にする（migration と、メニューの追加・編集の画面の変更が要り、この機能の範囲を超えるので不採用。必要になれば別の spec）。
  - 予約画面の応答を作る関数を管理画面から呼ぶ（有効なメニューだけで、キャッシュを持ち、形も違うので不採用）。

## R2. 管理画面の設定の応答は、無効のメニューも返す

- **Decision**: `getAdminSettingsSnapshot` の services は、今のまま無効のメニューも返す（`WHERE` を足さない）。無効を隠すのは画面の仕事にする。
- **Rationale**: API の形と内容を変えない（FR-014）。無効のメニューは、予約の詳細・予約一覧の絞り込み（選択中）・「無効のメニューも表示」・「有効化」のために、管理画面が持っている必要がある。`useSettings` の他の利用者（予約一覧の選択中の名前の表示、メニューの変更の「今付いている無効のメニュー」など）も、全部のメニューを前提にしている。
- **Alternatives considered**: 応答に `?include_inactive=` を足す（管理画面の画面ごとに別の取得になり、設定の応答のキャッシュ・再取得・`useSettingsSelect` の構造を変える。API の形の変更になり、範囲外。不採用）。

## R3. 隠す・出すは画面の状態にする

- **Decision**: `menu.tsx` が `showInactive`（`useState(false)`）を持つ。`useServiceList` は変えず、`menu.tsx` が `serviceList`（店舗で絞った、全部のメニュー）から次を導く: 隠れている件数 `inactiveCount`、表に出す `visibleServices`（`showInactive` なら全部、そうでなければ有効だけ）。状態は保存せず、店舗を切り替えても変えない。
- **Rationale**: 画面を開いている間だけの見え方の選びで、データでも設定でもない（FR-003）。`useServiceList(null)` の全店舗の一覧（組み合わせ割引の候補・詳細パネルの `services`）は、全部のメニューのまま渡す（隠さない）。件数は、表と同じ `serviceList` から数えるので、食い違わない（FR-002）。
- **Alternatives considered**:
  - 無効の表示を localStorage などに保存する（別の日に「メニューが消えた」と見間違える。保存の置き場・消し方・店舗ごとの扱いが増える。不採用）。
  - 店舗を切り替えたら選びをリセットする（要件にしない。決まりが 1 つのほうが分かりやすく、試験も少ない。不採用）。
  - `useServiceList` に `includeInactive` を足す（`allServices` の呼び出しの意味が変わり、利用者が増える。不採用）。

## R4. 行が消えたとき、閉じた後のフォーカス

- **現状**: `selectedService` は `serviceList.find` で出る。絞ると、無効化した行が `visibleServices` から消えて、`selectedService` が `null` になり、`ServiceDetailPanel` の `Sheet`（`open={!!service}`）が閉じる。Radix Dialog 1.3.1 の modal Content は、`onCloseAutoFocus` で必ず `preventDefault` し、`context.triggerRef.current?.focus()` だけを行う（`@radix-ui/react-dialog` の `DialogContentModal`）。FocusScope は、イベントが `defaultPrevented` なら前の要素へ戻さない。`ServiceDetailPanel` の Sheet は Trigger が無く（`sheet.tsx` は `SheetTrigger` を export しない）、`open={!!service}` で開閉するので、`triggerRef` は null。**今も、閉じるたびにフォーカスは `body` に落ちている**（jsdom の probe: handler なしでも、何もしない handler でも、閉じた後は `BODY`。行へ戻るのは、`preventDefault` して `row.focus()` したときだけ）。「Radix が開く前の要素へ返す」ことには頼れない。
- **Decision**: 閉じた後のフォーカスの行き先を、`menu.tsx` が、閉じる時点で決める。
  1. `selectedService` は `visibleServices` から探す。`selectedServiceId` が見つからなくなったら（読み込み中を除く）、`selectedServiceId` を `null` に戻す（選びを外したあとで、同じメニューのパネルが勝手に開き直らないように）。
  2. `ServiceDetailPanel` に、追加の任意の prop を 2 つ足す。`onCloseAutoFocus?: (event: Event) => void`（`SheetContent` へ渡す。`SheetContent` は残りの props を Radix へ転送する）と、`onDeleted?: (id: string) => void`（削除の成功で、`onClose()` の前に呼ぶ）。
  3. `menu.tsx` の `onCloseAutoFocus` は、**いつも** `event.preventDefault()` する。行き先は、(a) 開いた行（`ref` の Map で持つ）が描画されていて、かつ「削除が成功し、かつ「無効のメニューも表示」が選ばれていない」でないなら、その行。(b) それ以外は、checkbox。削除が成功して無効を出していないときは、行がまもなく消えると分かっているので、再取得が閉じる動きより遅くても、閉じる時点で checkbox へ移す。
  4. 行が、フォーカスを持ったまま、閉じた後に消える場合（利用者が閉じて行にフォーカスが戻った後で、ほかの人の操作の読み込み直しで消える）だけ、行の `ref` のコールバックで受ける。行が外された（`null`）とき、`queueMicrotask` の中で、その要素が `isConnected` でなく、`document.activeElement` が `body` なら、checkbox へフォーカスする（再描画での付け替えでは動かない）。3 だけでは、行が閉じた後に消える場合（フォーカスが行にあるまま消える）を拾えないので、必ず作る。
  5. 削除の確認のダイアログ（`PendingConfirmDialog`）には、既存の `returnFocusRef`（`pending-confirm-dialog.tsx`）を渡し、削除のボタンへ戻す。今は、取り消すとフォーカスが `body` に落ちる。
- **Rationale**: Radix の返しは当てにならず（`triggerRef` が null）、閉じるアニメーション（`data-[state=closed]:duration-300`）の後に起きるので、`effect` の中で `focus()` しても上書きされる。そのため、返す先を prop で渡す。行き先を閉じる時点で決めるので、設定の再取得が閉じる動きより早くても遅くても、同じ結果になる（SC-002）。先例は `PendingConfirmDialog` の `returnFocusRef` と `app-shell-v2.tsx` の返し先。共有の `ServiceDetailPanel` と `Sheet` には、任意の prop だけを足す（憲法 VIII）。利用者が閉じたときに行へ戻すのは新しい振る舞いで、憲法 VIII の MUST（閉じた後のフォーカスの戻り先を決める）を満たす。
- **Alternatives considered**:
  - `useFieldGoneFocus`（`admin-app/src/hooks/use-field-gone-focus.ts`）を使う: 1 つの欄が消えるときの仕組みで、複数の行と、Radix のフォーカスの返しとの順序を扱えないので不採用。
  - 無効化・削除の後も、行を残したままパネルを開いておく（既定の一覧が「使っているものだけ」という決まりと食い違う。不採用）。
  - 閉じたパネルの後は、次の行へフォーカスを移す（行の並びが予約画面の順で、どこへ行くかが利用者に分かりにくい。「無効のメニューも表示」は、いつも同じ位置にあり、消えた理由に関わる操作でもあるので、こちらを選ぶ）。
  - `setTimeout` で後からフォーカスする（Radix のアニメーションの時間に依存し、不安定。不採用）。
- **注意**: `Sheet` は modal（Radix Dialog）なので、パネルが開いている間は、外の「無効のメニューも表示」を操作できない。そのため、選びを外して開いているパネルのメニューが消える場合（FR-007）は、利用者の操作では起きない。画面の状態から導く守りで、試験は、パネルを置き換えた `menu.test.tsx` の状態の試験で確かめる（受け入れの場面にしない）。

## R5. 「無効のメニューも表示」の部品

- **Decision**: 素の `<input type="checkbox">` と `<label>`（`flex min-h-11 items-center gap-2 text-sm`、checkbox は `h-4 w-4 accent-primary`）。既存の「メンズ向けメニューにする」（`service-detail-panel.tsx`）と同じ作り。ラベルは「無効のメニューも表示（{N}件）」。件数が 0 のときも出し、押せなくしない（`disabled` にしない）。置き場所は、見出しの行の右側の、店舗の選択と「+ 追加」の並び（今の道具の並び）。`ref` で持つ。checkbox の `checked` と `onChange` だけで、`aria-*` を足す必要は無い（ラベルが名前、checked が状態）。切り替えの結果は、`role="status"` の領域（`sr-only`）に「無効のメニューを N 件表示しました」「無効のメニューを隠しました」と出して伝える（フォーカスの無い checkbox の名前が変わるだけでは、読み上げは知らせない。FR-016）。道具の並び（今は折り返さない `flex items-center gap-3`）は `flex-wrap` にし、ラベルは `whitespace-nowrap` にして、スマホの幅（約 343px）で、180px の店舗の選択と約 15 字のラベルと「+ 追加」が、横にあふれないようにする（FR-015）。
- **Rationale**: UI の部品に Switch は無く、依存も足さない。checkbox は、キーボード（Space）と読み上げの意味が最初から揃う。生の色を使わない（`accent-primary` は既存）。件数 0 で出し続けるのは、フォーカスの戻り先を消さないため（FR-006・Clarifications）。
- **Alternatives considered**: 件数 0 のときは隠す（フォーカスの戻り先が消えうる。不採用）。Switch の部品を足す（新しい部品と試験が増える。不採用）。ボタンで切り替える（選ばれているかの伝え方を、`aria-pressed` で作り直すことになる。checkbox で足りるので不採用）。

## R6. 予約一覧の絞り込み

- **Decision**: `reservations.tsx` の絞り込み（415〜430 行）は、`settings.services` から、`service.active || service.id === serviceId` のものだけを、サーバーの順のまま並べる。「 (停止中)」の付け方（`!service.active`）と `displayServiceName` は今のまま。項目を出す条件（`settings.services.length > 0`）も今のまま。選択中のメニューの Badge（467 行付近）は、全部のメニューから名前を探すので、今のまま。
- **Rationale**: 選択中のメニューが無効でも、選択肢から消えず、何で絞っているかが分かる（FR-009）。別のメニューに切り替えたら、無効のメニューは選択肢から消える。絞り込みの画面を重くしないため、「無効のメニューも表示」の操作は足さない。
- **Alternatives considered**: 絞り込みにも「無効を出す」操作を足す（範囲外にした。必要になれば別の変更）。無効のメニューを選択肢の最後にまとめる（サーバーの順を崩すので不採用）。

## R7. 削除の確認の文

- **Decision**: `service-detail-panel.tsx` の `PendingConfirmDialog` の `description`（約 585〜588 行）を、`「${name}」を削除しますか？削除すると、お客様の予約画面とメニュー一覧（無効を表示していないとき）に出なくなります。これまでの予約の記録は残ります。将来の予約がある場合は削除できません。` にする。題名・ボタンの文は変えない。
- **Rationale**: 今の文は、「削除」が論理削除であること、予約の記録が残ることを伝えていない。オーナーが「削除」したメニューが一覧に無効のまま残り続けたのは、この動きが伝わっていなかったため。管理画面の文言で、お客様には届かない。

## R8. 予約作成パネルと、メニューの変更の選択

- **Decision**: `reservation-create-panel.tsx` の `storeServices`（709 行付近）は変えない（有効で店舗が同じメニューを、サーバーの順のまま出す）。公開 source の specs/011-reservation-menu-change の共通の選択部品（PR-B）の選択も、同じ設定の応答を使うので、順を引き継ぐ。
- **Rationale**: サーバーの順を変えるだけで、三つの画面が同じ並びになる（FR-012）。選択部品の見た目（まとまり・検索・印）は、別の spec に回す（spec の Assumptions）。PR-B の作業が同じファイルを触る可能性があるので、この機能は、選択部品のマークアップに触れない。試験で、サーバーの順のまま出ることを固定する（既に今も並べ替えないので、今のコードで通る固定の試験）。カテゴリと組み合わせの候補（R1）は、既存の試験が固定済みなので、足さない。

## R9. 試験の方針

- **Worker**: `test/admin-settings-service-order.test.ts`（新規）。2 店舗以上に、脱毛・メンズ向けの印のあるもの・フェイシャル・マッサージ・ネイル・フットケア・種類の無い管理画面から足した形のメニューを、有効と無効の両方で作る。次を確かめる。
  - 管理画面の設定の応答（`getAdminSettingsSnapshot` と、HTTP の経路の両方か、どちらか 1 つ）の有効なメニューの ID の列が、店舗ごとに、予約画面の応答の ID の列と一致する。今のコードは名前順なので赤になる。
  - 店舗の ID が先頭の鍵である（複数の店舗で、店舗が混ざらない）。
  - 無効のメニューも、同じ並びの規則の位置に入る（無効が後ろにまとまらない）。
  - 予約画面の ID の列が、固定の期待の列（試験の中に直に書く。コードと同じ計算をしない）と一致する（今のコードで緑。変更の前後とも緑）。
- **管理画面**: `menu.test.tsx`（既定で有効だけ、無効の表示と件数、空の状態、店舗の切り替えで選びが残る、行が消えたときにフォーカス）、`menu-focus.test.tsx`（新規。本物の `ServiceDetailPanel` と `Sheet`、フックのモックで、無効化・削除の後のフォーカス。閉じる動きは、`getComputedStyle` の `animationName` を stub して `animationend` を後から送り、行が消えるのが閉じる前の場合と後の場合の両方を再現する）、`service-detail-panel.test.tsx`（削除の確認の文、`onCloseAutoFocus` が渡る）、`reservations.test.tsx`（絞り込みの選択肢）、`reservation-create-panel.test.tsx`（サーバーの順のまま）。期待値は固定の値で書く。
- **赤の確認**: 並び、隠す、フォーカス、絞り込み、削除の文は、今のコードで失敗することを先に見る。今の動きの固定（予約画面の並び、作成パネルの順、無効化・有効化でパネルが開いたまま）は、前後とも緑。「無効のメニューも表示」の操作が要るもの（既定で隠す、無効を出したときの削除）と、閉じた後のフォーカスの行き先（利用者が閉じたときを含む）は、新しい振る舞いで、今のコードでは赤。

## R10. 本番の状態と、この機能の外の作業

- 本番では、オーナーが以前に「削除」したメニューが無効のまま一覧に残り続けている（これが、この機能の背景）。オーナーが消したいメニュー（メンズ・マッサージ・ネイルのフット）は、多くがすでに無効で、残りの有効なものを、公開 source の specs/011-reservation-menu-change（予約のメニューの変更）が出た後に、必要な予約のメニューを変えてから、アプリの「削除」で消す（データの変更で、この機能に含めない）。角質ケアは残す。件数・日付・店舗ごとの数は、公開 source の文書に書かない（憲法 III）。
- 予約を手で入れる画面のメニューの選択は、並びが予約画面と同じになり、脱毛が先頭に来る。
- メンズ向けの予約窓の機能とメンズ向けの設定の操作は、メニューが無くなっても残す（範囲外）。
