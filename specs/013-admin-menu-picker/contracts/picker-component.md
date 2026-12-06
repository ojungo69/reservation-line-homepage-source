# Contract: 選択部品と、グループ分けの部品

対象: `admin-app/src/components/schedule/service-picker.tsx`（公開 #127 が作る `ServicePicker`）、`admin-app/src/lib/service-pricing.ts`（グループ分けの部品）、`admin-app/src/components/ui/select.tsx`（`SelectLabel`）、予約一覧の絞り込み。実装の基点で、#127・#128 の内容と合うかを確かめ直す。

## 1. 部品（`service-pricing.ts`）

| 名前 | 入力 | 出力 |
|---|---|---|
| `menuGroupOf(service)` | `{ name: string; mensMenu?: boolean }` | `mensMenu` が真なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"` |
| `nameWithoutCategory(name)` | `string` | `categoryOfName(name)` が null なら `name`。そうでなければ、最初の「｜」の後ろの前後の空白を除いた文字列。空なら `name` |
| `groupMenus(items)` | `T extends { name: string; mensMenu?: boolean }` の配列 | `{ group: string; items: T[] }[]`。グループの順は最初の登場順、`items` の中は入力の順のまま。入力を変更しない。空の入力は空の配列 |
| `groupMenusByStore(services, stores)` | `services`: `{ storeId: string }` を持つ配列、`stores`: `{ id: string; name: string }` の配列 | `{ storeId: string; storeName: string; items: T[] }[]`。店舗の順は `stores` の順、`items` の中は入力の順のまま。メニューを持たない店舗は出さない。`stores` に無い `storeId` は、最後に `storeName: "不明な店舗"` で 1 つのグループにまとめる |

- 副作用なし。DOM・API に触れない。
- 規則は `categoryOfName` と同じ「最初の全角の `｜`」の規約（前後の空白を除く。先頭の `｜` は種類なし）。

## 2. `ServicePicker`（`service-picker.tsx`）

引数は #127 の部品のまま、項目の型に任意の項目を 1 つ、部品に任意の prop `grouped` を 1 つ足す。

```ts
export type ServiceChoice = SelectableService & {
  name: string;
  inactive?: boolean;
  mensMenu?: boolean; // 追加。無ければ偽として扱う
};
// 追加の prop: grouped?: boolean（既定は偽）
```

引数（`storeId`・`services`・`selectedIds`・`totalMinutes`・`overLimit`・`unavailableNotice`・`onToggle`・`idPrefix`）の型と意味は変えない。`grouped` が偽（既定）のとき、DOM・クラス・見た目は #127 の部品と同じ（一覧の枠は `max-h-48 space-y-0.5 overflow-y-auto rounded-md border p-2`、要約と案内は `fieldset` の直下の `<p>`、`scroll-mb` なし。見出し・帯・画面に出ない名前の接頭辞も無く、メンズの印があっても名前は全名）。以下の「出力の DOM」と「固定の帯」は、`grouped` が真のとき。`onToggle` には今と同じくメニューの ID が渡る。

### 出力の DOM（`grouped` が真）

| 状態 | DOM |
|---|---|
| `services` が空 | 今と同じ。`storeId` があれば「選択できるメニューがありません」、無ければ「店舗を選択してください」。見出し・帯は出さない |
| グループが 1 つ | 一覧の枠（`space-y-0.5 rounded-md border p-2`。`max-h-48 overflow-y-auto` は無い）の中に、今と同じ平らな項目。項目の構造と名前は今と同じ全名「`{name} ({durationMinutes}分)`」。まとまりの印・見出し・画面に出ない名前の接頭辞は無い。枠・固定の帯・`scroll-mb-28` は、見出しの有無に依らず変わる（FR-008〜010） |
| グループが 2 つ以上 | 一覧の枠の中に、グループごとに `<div role="group" aria-labelledby="{idPrefix}-group-{n}">`。その先頭に見出し `<p id="{idPrefix}-group-{n}">{グループの名前}</p>`（heading の要素・役割にしない）、続いて項目。項目の見える名前は「`{nameWithoutCategory(name)} ({durationMinutes}分)`」。読み上げの名前は、前置きを除いた項目（`nameWithoutCategory(name) !== name`）と `mensMenu` の項目では、`<span className="sr-only">{グループの名前}｜</span>` を名前の先頭に置き、「脱毛｜A (60分)」「メンズ｜A (60分)」にする（同じ本体の名前を区別する）。「その他」のグループの項目は接頭辞なし。`n` は 0 から、グループの順 |

- 項目（`<label>` の中の `<input type="checkbox">`、注意の文）の構造・クラス・無効化の規則は、#127 の部品のまま。`input` に `scroll-mb-28` を足す。
- 使われていないメニュー（`inactive`）は、`menuGroupOf` で決まるグループの中に、今と同じ注意の文（「使われていないメニューです。外すと選び直せません」）つきで出る。グループの順にも、`inactive` は影響しない。
- 項目の並びは、`services` の並びを保つ。画面側で並べ替えない。
- 選択を変えても、グループ分けと並びは変わらない。

### 固定の帯（`grouped` が真）

`selectedIds.length > 0`、`limitHintVisible`、`overLimit`、`unavailableNotice` のどれかが真のときだけ、`<div className="sticky bottom-0 z-10 space-y-1 border-t bg-popover py-1">` を一覧の枠の後ろ（`fieldset` の中）に置く。中の 4 つの `<p>`（要約・上限の案内・超過の警告・利用不可の案内）の `id`（`{idPrefix}-summary` など）・`role`（`alert`・`status`）・文言・表示の条件・`fieldset` の `aria-describedby` は #127 の部品のまま。

### 変えないもの

選択の上限（12 件・235 分）と、`canAddService` による無効化、`MAX_SERVICE_SELECTIONS`・`MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES` の文言、`legend`（「メニュー（複数選択可）」）、`idPrefix` の既定値（`rcp-service`）。

## 3. 呼び出し側

- `reservation-create-panel.tsx`: 既存の `useAuth()` の分割代入に `menuChange` を足し、`grouped={menuChange === true}` を渡す（1〜2 行だけ）。`storeServices` は `settings?.services`（`Service`。`mensMenu: boolean` を必ず持つ）を絞り込んだ配列で、そのまま `services` に渡るので、`ServiceChoice` の任意の `mensMenu` を読めば、印は部品に届く。
- `reservation-menu-dialog.tsx`: `ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足し、`ServicePicker` に `grouped` を渡す（ダイアログの入口が `menuChange` の後ろなので常に）。それ以外は変えない。
- どちらも、確定で送る内容（`serviceIds`）は変わらない。

## 4. 予約一覧の絞り込み（`pages/reservations.tsx`）

1. 選択肢 = `settings.services.filter((s) => s.active || s.id === serviceId)`（#128 の規則のまま）。
2. `groupMenusByStore(選択肢, settings.stores)`。ページが既に読む `menuChange`（`menuChangeOn`）が真で、結果が 2 つ以上: `<SelectGroup key={storeId}><SelectLabel>{storeName}</SelectLabel>…<SelectItem>…</SelectItem></SelectGroup>`。`menuChangeOn` が偽、または結果が 1 つ以下: 今と同じ平らな `<SelectItem>`。
3. 項目の文言（`displayServiceName(name)` と、無効のとき ` (停止中)`）、`value`、「全メニュー」の先頭の項目は変えない。
4. `SelectLabel` は、選べず、キーボードの移動・文字の入力による選択の対象にならない。

## 5. `SelectLabel`（`select.tsx`）

`SelectLabel` を export する。`SelectPrimitive.Label` を `className`（`py-1.5 pl-8 pr-2 text-xs font-medium text-muted-foreground` と、呼び出し側の `className`）つきで包む。ほかの export の振る舞いは変えない。

## 6. 試験で固定すること

- 部品: [research.md](../research.md) R7 の場合の表、並びと入力を変更しないこと、`groupMenusByStore` の店舗の順・不明な店舗・空の店舗。
- 選択部品: `grouped` を渡さないとき、今と同じ DOM・クラス（見出し・帯・`scroll-mb-28` が無く、`max-h-48 overflow-y-auto` が残る。メンズの印があっても全名）。`grouped` が真のとき: 見出しの数、グループの順、中の順、名前の前置きの除去、1 グループのときの項目の構造・名前・まとまりの無いことが今と同じであること（枠の `max-h-48` が無いこと、帯、`scroll-mb-28` は別に固定）、同じ本体の名前を持つ項目（印のある「A」、「脱毛｜A」、「フェイシャル｜A」）が、チェックボックスの名前で区別できること、`role="group"` と名前、使われていないメニューの位置、帯の中の `id`・`role`、帯が条件のときだけあること（`bg-popover`、`bg-background` でないこと）、`scroll-mb-28`、`onToggle` の ID。
- 呼び出し側: 作成パネルは、`menuChange` が真のときだけ `grouped` を渡すこと（偽・未定義では今と同じ表示）、`Service` の印が部品に届くこと（印があり前置きが無いメニューが「メンズ」に入る）、ダイアログは、組み立てで `mensMenu` と `grouped` を渡すこと。どれも、確定で送る `serviceIds` が同じこと。
- 絞り込み: `menuChange` が真で 2 店舗のときラベルとグループ、`menuChange` が偽なら 2 店舗でもラベルなし、1 店舗でラベルなし、選んでいる無効のメニューが自分の店舗のグループに入ること、ラベルが選べないこと。
