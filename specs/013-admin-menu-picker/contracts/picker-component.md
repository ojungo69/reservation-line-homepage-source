# Contract: 選択部品と、グループ分けの部品

対象: `admin-app/src/components/schedule/service-picker.tsx`（公開 #127 が追加した `ServicePicker`。公開 source の specs/011-reservation-menu-change の PR-B）、`admin-app/src/lib/service-pricing.ts`（グループ分けの部品）、`admin-app/src/components/ui/select.tsx`（`SelectLabel`）、予約一覧の絞り込み。実装の基点 `aaf86f0` で、公開 #127・#128 の内容と合うことを確認済み（tasks.md の T001）。

## 1. 部品（`service-pricing.ts`）

| 名前 | 入力 | 出力 |
|---|---|---|
| `menuGroupOf(service)` | `{ name: string; mensMenu?: boolean }` | `mensMenu` が真なら `"メンズ"`、そうでなければ `categoryOfName(name) ?? "その他"` |
| `nameWithoutCategory(name)` | `string` | `categoryOfName(name)` が null なら `name`。そうでなければ、最初の「｜」の後ろの前後の空白を除いた文字列。空なら `name` |
| `groupMenus(items)` | `T extends { name: string; mensMenu?: boolean }` の配列 | `{ group: string; items: T[] }[]`。グループの順は最初の登場順、`items` の中は入力の順のまま。入力を変更しない。空の入力は空の配列 |
| `groupMenusByStore(services, stores)` | `services`: `{ storeId: string }` を持つ配列、`stores`: `{ id: string; name: string }` の配列 | `{ storeId: string; storeName: string; items: T[] }[]`、または `null`。店舗の順は `services` での各店舗の最初の登場順（`stores` の順ではない）、`storeName` は `stores` から引く、`items` の中は入力の順のまま。メニューを持たない店舗は出さない。`stores` に無い `storeId` のメニューが 1 件でもあれば `null`（起きない場合の保険。`services.store_id` は `stores(id)` への NOT NULL の外部キー。呼び出し側は、`null` のとき今と同じ平らな一覧にして、メニューを失わない） |

- 副作用なし。DOM・API に触れない。
- 規則は `categoryOfName` と同じ「最初の全角の `｜`」の規約（前後の空白を除く。先頭の `｜` は種類なし）。

## 2. `ServicePicker`（`service-picker.tsx`）

引数は公開 #127 の部品のまま、任意の prop `grouped` を 1 つと、項目の型に任意の項目を 1 つ足す（追加の任意の prop だけなので、憲法 VIII の 1 つ目の MUST を満たす）。`grouped` を渡さない呼び出しは、今と同じ出力。作成パネルとメニュー変更のダイアログが渡す（3）。

```ts
export type ServiceChoice = SelectableService & {
  name: string;
  inactive?: boolean;
  mensMenu?: boolean; // 追加。無ければ偽として扱う
};
// ServicePicker の引数に追加: grouped?: boolean（真のときだけ新しい表示。無ければ今と同じ出力）
```

今の引数（`storeId`・`services`・`selectedIds`・`totalMinutes`・`overLimit`・`unavailableNotice`・`onToggle`・`idPrefix`）の型と意味は変えない。`onToggle` には今と同じくメニューの ID が渡る。

### 出力の DOM

| 状態 | DOM |
|---|---|
| `grouped` が無い | 今と同じ（`max-h-48 space-y-0.5 overflow-y-auto rounded-md border p-2` の枠の中に、平らな項目と全名。名前の「｜」と `mensMenu` を見ない。グループ・見出し・画面に出ない接頭辞は無い） |
| `services` が空 | `grouped` の有無に依らず今と同じ。`storeId` があれば「選択できるメニューがありません」、無ければ「店舗を選択してください」。見出しは出さない。`unavailableNotice` が真なら、`role="status"` の案内が今と同じ位置に出る（再予約で、店舗にメニューが無いとき、作成パネルがこの状態で `unavailableNotice` を渡す）。`fieldset` の `aria-describedby` の ID は、いつも画面にある要素に届く |
| `grouped`、グループが 1 つ | 一覧の枠（`max-h-[60dvh] space-y-0.5 overflow-y-auto rounded-md border p-2`。`max-h-48` は無い）の中に、今と同じ平らな項目。項目の構造と名前は今と同じ全名「`{name} ({durationMinutes}分)`」。種類ごとのまとまり（一覧の枠の中の `role="group"`。外の `<fieldset>` の暗黙の group の役割は数えない）・見出し・画面に出ない名前の接頭辞は無い |
| `grouped`、グループが 2 つ以上 | 同じ枠の中に、グループごとに `<div role="group" aria-labelledby="{idPrefix}-group-{n}">`。その先頭に見出し `<p id="{idPrefix}-group-{n}" className="pt-2 pb-1 text-xs font-medium text-muted-foreground">{グループの名前}</p>`（heading の要素・役割にしない。貼り付けない（`sticky` にしない。research.md R3）。色は意味のある token で、ライトは #6E6E73 と #FFFFFF で約 5.1:1、ダークは #A1A1A6 と #1C1C1E で約 6.6:1）、続いて項目。**グループの名前が「その他」のグループ**: 項目は、前置きを除かず、全名「`{name} ({durationMinutes}分)`」のまま、画面に出ない接頭辞も付けない（名前が「その他｜X」のメニューは、`categoryOfName` が「その他」を返すので、このグループに入り、全名で出る）。**それ以外のグループ**: 項目の見える名前は「`{nameWithoutCategory(name)} ({durationMinutes}分)`」。読み上げの名前は、前置きを除いた項目（`nameWithoutCategory(name) !== name`）と `mensMenu` の項目では、`<span className="sr-only">{グループの名前}｜</span>` を名前の先頭に置き、「脱毛｜A (60分)」「メンズ｜A (60分)」にする（同じ本体の名前を区別する）。ただし、同じグループの中で `nameWithoutCategory(name)` が同じになる項目（中の空白をまとめて比べる）が 2 つ以上あるとき（印のある「A」と印の無い「メンズ｜A」、「脱毛｜A」と「脱毛 ｜A」、「部分 B」と「部分  B」）は、その項目はどれも全名「`{name} ({durationMinutes}分)`」で出し、接頭辞を付けない。全名に戻した名前が、同じグループのほかの項目の前置きを除いた名前と同じになるとき（「脱毛｜A」「脱毛 ｜A」「脱毛｜脱毛｜A」）は、そのグループの項目をすべて全名で出す。そのとき、名前の種類がグループの名前と違う項目（`mensMenu` の項目。印のある「Z」や「脱毛｜Z」）は、読み上げの名前の先頭に `{グループの名前}｜` を置く。そうして作った読み上げの名前が、同じグループのほかの項目の読み上げの名前と同じになるとき（印のある「脱毛｜Z」と「メンズ｜脱毛｜Z」）は、その項目は接頭辞を付けずに全名で読む（今は区別できる項目を、同じ名前にしない）。`n` は 0 から、グループの順 |

- 項目（`<label>` の中の `<input type="checkbox">`、注意の文）の構造・クラス・無効化の規則は、公開 #127 の部品のまま。
- 使われていないメニュー（`inactive`）は、`menuGroupOf` で決まるグループの中に、今と同じ注意の文（「使われていないメニューです。外すと選び直せません」）つきで出る。グループの順にも、`inactive` は影響しない。
- 項目の並びは、`services` の並びを保つ。画面側で並べ替えない。
- 選択を変えても、グループ分けと並びは変わらない。

### 枠の下の案内

要約・上限の案内・超過の警告・利用不可の案内の 4 つの `<p>` は、`grouped` の有無に依らず、今と同じく一覧の枠の後ろ（`fieldset` の中、通常の流れ）に置く。`id`（`{idPrefix}-summary` など）・`role`（`alert`・`status`）・文言・表示の条件・`fieldset` の `aria-describedby` は公開 #127 の部品のまま。画面に貼り付けない。

### 変えないもの

選択の上限（12 件・235 分）と、`canAddService` による無効化、`MAX_SERVICE_SELECTIONS`・`MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES` の文言、`legend`（「メニュー（複数選択可）」）、`idPrefix` の既定値（`rcp-service`）、`grouped` を渡さない呼び出しの出力。

## 3. 呼び出し側

- `reservation-create-panel.tsx`: `grouped` を渡す 1 行を足す。`storeServices` は `settings?.services`（`Service`。`mensMenu: boolean` を必ず持つ）を絞り込んだ配列で、そのまま `services` に渡るので、`ServiceChoice` の任意の `mensMenu` を読めば、印は部品に届く（試験で固定する）。型が通らないときだけ、`mensMenu` を渡す 1 行も足す。
- `reservation-menu-dialog.tsx`: `grouped` を渡し、`ServiceChoice` の組み立てに `mensMenu: s.mensMenu` を足す。それ以外は変えない。ダイアログの入口は、公開 source の specs/011-reservation-menu-change の切り替えの後ろのまま。
- どちらも、確定で送る内容（`serviceIds`）は変わらない。
- ほかの呼び出しは無い（公開 #127 のマージの後の公開 main で確かめた。T001 で確かめ直す）。予約一覧の絞り込み（4）は Radix の `Select` で、`ServicePicker` を使わない。

## 4. 予約一覧の絞り込み（`pages/reservations.tsx`）

1. 選択肢 = `settings.services.filter((s) => s.active || s.id === serviceId)`（公開 #128 の規則のまま）。
2. `groupMenusByStore(選択肢, settings.stores)`（店舗の順は選択肢での最初の登場順。店舗名は `settings.stores` から）。結果が 2 つ以上: `<SelectGroup key={storeId}><SelectLabel>{storeName}</SelectLabel>…<SelectItem>…</SelectItem></SelectGroup>`。結果が 1 つ以下、または `null`: 今と同じ平らな `<SelectItem>`。
3. 項目の文言（`displayServiceName(name)` と、無効のとき ` (停止中)`）、`value`、「全メニュー」の先頭の項目は変えない。
4. `SelectLabel` は、選べず、キーボードの移動・文字の入力による選択の対象にならない。

## 5. `SelectLabel`（`select.tsx`）

`SelectLabel` を export する。`SelectPrimitive.Label` を `className`（`py-1.5 pl-8 pr-2 text-xs font-medium text-muted-foreground` と、呼び出し側の `className`）つきで包む。ほかの export の振る舞いは変えない。

## 6. 試験で固定すること

- 部品: [research.md](../research.md) R7 の場合の表、並びと入力を変更しないこと、`groupMenusByStore` の店舗の順（`services` での最初の登場順。`stores` の順と違う入力でも登場順になること）・`stores` に無い店舗（`null`）・空の店舗。
- 選択部品: `grouped` が無いとき、「｜」のある名前と `mensMenu` の項目を混ぜても、今と同じ出力（平らな一覧、`max-h-48`、全名、見出しと `role="group"` が無い）。`grouped` のとき: 見出しの数、見出しの `<p>` が `text-muted-foreground` と `text-xs` を持つこと（色の組は今ある token のもので、新しいコントラストの試験は足さない）、グループの順、中の順、名前の前置きの除去（「その他」のグループでは除かない）、1 グループのときの項目の構造・名前・まとまりの無いことが今と同じであること、同じ本体の名前を持つ項目（印のある「A」、「脱毛｜A」、「フェイシャル｜A」）と、「その他｜X」と「X」が、チェックボックスの名前で区別できること、同じグループの中で前置きを除いた名前が同じになる項目（印のある「A」と「メンズ｜A」、「脱毛｜A」と「脱毛 ｜A」）が、全名で、名前で区別できること、`role="group"` と名前、使われていないメニューの位置、枠が `max-h-[60dvh]` と `overflow-y-auto` を持ち `max-h-48` を持たないこと。`grouped` の有無に依らず: 4 つの案内が枠の外（枠の後ろ）にあり、`id`・`role` が今と同じこと、`onToggle` の ID。
- 呼び出し側: 作成パネルは、`grouped` を渡し、`Service` の印が部品に届くこと（印があり前置きが無いメニューが「メンズ」に入る）、確定で送る `serviceIds` が同じこと。ダイアログは、`grouped` と組み立ての `mensMenu` を渡すこと、確定で送る `serviceIds` が同じこと。
- 絞り込み: 2 店舗のときラベルとグループ、1 店舗でラベルなし、`stores` に無い店舗のメニューがあれば平らな一覧で失わないこと、選んでいる無効のメニューが自分の店舗のグループに入ること、ラベルが選べないこと（本物の Radix の `Select` で、ArrowDown と先頭の文字の入力（typeahead）がラベルを飛ばすことも。tasks.md T004）。
