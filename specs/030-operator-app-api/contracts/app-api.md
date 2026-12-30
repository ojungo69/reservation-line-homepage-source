# 030 契約（v1）

経路は `/api/admin/app/v1/*`。JSON、UTF-8、`Cache-Control: no-store`。時刻は UTC の ISO 8601、日は日本時間の `YYYY-MM-DD`。問い合わせの文字列（`?` から後）は使わない。項目を足すのはいつでもよく、消す・意味を変えるときは v2 を作る。

## 通すかどうか

`X-Device-Auth` は JWS（ES256、`header.payload.signature`）。

- header は、いつも `eyJhbGciOiJFUzI1NiIsInR5cCI6ImRldmljZS1wcm9vZitqd3QifQ`。
- payload は `iat`（秒）、`m`（メソッド）、`u`（完全な URL の SHA-256）、`b`（本文の SHA-256。無ければ空の列のもの）。ハッシュは 16 進の小文字 64 文字。
- 署名は 64 バイトの r‖s。

| 番号と `error` | 意味 |
|---|---|
| 404 `off` | この環境で切ってある、経路の綴りが違う |
| 401 `device` | 登録していない、つなぎ終わっていない、署名が違う、使えない人、90 日使っていない |
| 401 `stopped` | 止めた端末（本人の署名があるときだけ） |
| 401 `clock` | 時計が 60 秒を超えてずれている |
| 503 `busy` | 入口の公開鍵を取れない。登録は切れていない |
| 413・400 `invalid` | 本文が 64 KB を超える、形が違う |
| 429 `wait` | 書き込みの回数の上限（管理画面の API と同じ） |

## 端末

- `POST /pair` `{ code, publicKey, model?, appVersion? }` → `{ ok, state: "waiting" | "paired", label }`。署名は本文の公開鍵で確かめる。最初に届いた鍵だけを受け取る。`paired` になるまで、ほかの経路は使えない。
- `PUT /device` `{ pushToken?: string | null, pushEnvironment?, appVersion?, expiresAt? }`。`pushEnvironment` は `production` か `sandbox` で、`pushToken` を送るときは必須。省いた項目は、今の値のまま残る（宛先がまだ届いていない間も、版と期限を伝えられる）。`pushToken: null` は、宛先を消す。どれも無い本文は 400。

## 読む（組 `read`）

`GET /desk`: 今日の 14 日前から 76 日後まで。1,000 行を超えて欠けるときは 500 `incomplete`。

```ts
{ now, from, to, stores: { id, name }[],
  menus: { id, storeId, name, minutes, within?: string[] }[],   // within の相手と一緒なら、時間を足さない
  rules: { cleaning, step },
  hours: { storeId, date, open: Span[], free: Span[], closure: string | null }[],
  bookings: Booking[], requests: Booking[],                      // requests は日付に関係なく全部、answerBy の早い順
  blocks: { id, storeId, start, end, source: "minimo" | "google" | "desk", label, url?, bookingId? }[],   // url と bookingId は、google だけ（038）
  memos: { id, storeId, start, end, label, url, bookingId? }[],  // 重なりのため取り込まなかった Google の予定。時間は押さえない（034。前の版の答えには無い）
  holds: boolean,                                                // 組 `hold` が開いているか（037。前の版の答えには無い）
  adopts: boolean,                                               // 組 `adopt` が開いているか（038。前の版の答えには無い）
  registers: boolean,                                            // 組 `register` が開いているか（039。項目が無ければ登録不可）
  edits: boolean,                                                // 組 `edit` が開いているか（040。項目が無ければ従来の日時変更だけ）
  profiles: boolean,                                             // 組 `profile` が開いているか（041。項目が無ければ編集・登録取消は不可）
  closures: boolean,                                             // 組 `closure` が開いているか（042。無ければ作成・取消は不可）
  visits: boolean,                                               // 組 `visit` が開いているか（043。無ければ来店操作は不可）
  finds: boolean,                                                // 組 `find` が開いているか（044。無ければ予約検索・変更履歴は不可）
  transfers: boolean,                                            // 店替えが使えるか（045。無ければ不可）
  series: boolean,                                               // まとめ予約が使えるか（046。無ければ不可）
  canSetHours: boolean,                                          // 曜日の営業時間を変更できるか（047。無ければ不可）
  stats: boolean,                                                // 月別の集計を読めるか（047。無ければ不可）
  closureList: Closure[],                                        // 表示期間と重なる休業（042）
  alerts: { kind: "line" | "answer" | "change" | "push", text }[] }   // line は月の送信を使い切ったとき。ほかは、その組を切ってある間

Closure = { id, storeId, start, end, label: string | null }
Booking = { id, version, status: "pending" | "confirmed" | "visited" | "no_show" | "rejected" | "cancelled" | "expired",
  storeId, start, end, release,                                  // end は施術の終わり、release は枠が空く時刻
  customer: { id, name }, menus: { id, name }[], requestedAt, answerBy }  // answerBy は期限と来店の早い方
```

- `open` は、営業時間から休業を引いた残り。`free` は、そこから占有と外の予定を引いた、いまより後の残り。枠が 1 つに決まらない店の `free` は空。
- 開始時刻の決まり: 日本時間の `rules.step` 分ごと（0 分、15 分…）。施術と `rules.cleaning` が `free` の 1 本に収まる。開店がこの区切りの時刻でない日は、Web の管理画面と候補の並びがずれる（管理画面は開店の時刻から数える）。どちらの時刻でも入る。
- `url` は、その予定を Google で開く先。`bookingId` は、その予定から作った予約（038）。予約が取り消されておらず、だれも予定を直していない間だけ付く。付いたものは、Google で消してよい。
- `label` と `closure` は人が打った文なので、日本の電話番号とメールアドレスを伏せる（海外の番号は伏せない）。

| 経路 | 答え |
|---|---|
| `GET /bookings/:id` | `{ booking, customer, phone, notes: { allergy, memo }, can, clashes: { id, start, end, label }[] }` |
| `POST /customers/search` `{ text }` | `{ customers }`（20 件まで）。名前、カナ、電話番号の 3 桁以上の一部。ひらがなとカタカナは同じに扱う（半角カナで登録された分は見つからない。ひらがなとカタカナが混ざって登録された分は、同じ混ざり方か、片方だけの部分で見つかる）。空なら最近の人 |
| `GET /customers/:id` | `{ customer, phone, notes, tell, next: Booking[], past: Booking[], can: { edit: boolean, withdraw: boolean } }` |

`Customer = { id, name, kana, phoneTail, visits, last: { start, storeId, menuIds, menuText } | null, next: { start, storeId } | null }`

予約の `can` は、いまできる操作と、そのときの知らせ: 承認待ちなら `approve`（友だちで、`answerBy` の前だけ）と `reject`、確定した先の予約で来店前なら `move` と `cancel`。`move` ができ、組 `edit` が開いているときは `revise` も付く。値は開始を変えた場合の見込みで、`move` と同じ。知らせは `"line"`、`"none"`（届かない）、`"unlikely"`（月の送信数が目安を超えた）。`move` ができ、組 `transfer` が開いていれば `transfer: "none"` が付く。受付を止めた方と、しまった方（アーカイブ）には、`revise` と `transfer` を付けない（書き込むと 409 `blocked`）。切ってある組の操作は入れない。

`clashes` は、承認待ちの施術の時間に重なる外の予定（最後の `rules.cleaning` 分だけの重なりは含めない）。アプリからの承認は、見せた番号を更新時にも照合する。

## 予約を探す・変更の記録を読む（044）

組 `find` は `local` と `staging` だけ。どれも読み取りで、操作番号は使わない。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /bookings/search` | `{ text?, from?, to?, storeId?, menu?, status?, after? }` | `{ ok: true, items: [{ booking: Booking, phoneTail }], next }` |
| `POST /bookings/:id/history` | `{ after? }` | `{ ok: true, items: [{ at, actor, action, fields?, before?, after?, bookingId?, bookingStart? }], next }`。`bookingStart` は、その予約の今の来店日時（記録した時のものではない） |
| `POST /customers/:id/history` | `{ after? }` | 予約の変更履歴と同じ形 |

- 検索は全条件の一致。未統合・未アーカイブの顧客を対象に、`text` は顧客検索と同じ名前・よみ・電話の一部、`menu` は予約時の各メニュー名の部分一致（各 100 字まで）。写しが 1 件もない予約は主メニューの現在名を使う。`phoneTail` は末尾 4 桁か `null`。
- `menu` は全角・半角スペースを除き、半角英字の大文字と小文字を区別しない。ほかの文字は全角と半角、ひらがなとカタカナを区別する。
- `from` と `to` は両方指定して開始日で 1〜92 日、両端を含む。両方省けば全期間。`status` は `Booking.status` の 7 種類から 1 つ。`visited` はチェックインと完了、`cancelled` はお客様と店による取消を含む。
- 予約は開始・予約番号、履歴は記録時刻・記録番号の降順で各 50 件まで。`next` は順に `{ start, id }`、`{ at, id }`。時刻は UTC の `YYYY-MM-DDTHH:mm:ss.sssZ`。同じ条件の `after` に渡す。末尾は `null`。条件なし、未知の項目、型や範囲の誤りは 400 `invalid`。
- 履歴の対象は予約とそれに対応する来店、または顧客本人とその予約・来店。対象なし、顧客の統合・アーカイブ済みは 404 `gone`。記録がなければ空配列。予約と結び付く記録だけに `bookingId` を付ける。削除した手入力の来店は、削除の記録で本人と確認できた分に限る。
- Google 予定の削除を予約取消として承認した記録は、予約と顧客の両方に出す。顧客統合は統合先に出し、統合元のプロフィール変更は含めない。
- `actor` は登録した担当者の表示名、「お客様」「Google」「自動処理」「担当者不明」のいずれか。`action` は成功した操作の識別子。`fields` は変更した欄名の配列。名前、よみ、電話、メモ、アレルギー、施術記録などの値や監査原文は返さない。
- `before` と `after` は記録がある項目だけ。店 `storeId`、手入力の来店日 `date`、開始 `start`、片付け終了 `release`、順序つきの施術 `menuIds`、施術分 `minutes`、記録時の状態 `status`・`archived`。作成時は `after`、削除時は `before` だけ。状態は記録の値で、チェックイン `checked_in` と完了 `completed` を区別する。
- 手入力の顧客登録は記録があれば `after.storeId` に登録店を返す。キャンセル料は `after.unpaid`（未納なら `true`）を返し、受取と受取取消だけ `after.operation` にそれぞれ `receive`、`undo_receipt` を付ける。

## 書く

本文に `key`（UUID。1 回の操作に 1 つ。送り直しも同じ番号。別の予約や、別の人の操作に使い回さない）。予約を変えるものは `version` も必須。成功は `{ ok, booking, tell }` で、`booking` は答えた時点の状態。番号は操作ごとに別のもので、承認の番号でお断りを送っても、承認の結果は返さない。済んだ番号には、中身を直して送っても、その番号で済んだ予約をいまの姿で返す（二重には入らない）。頼んだとおりかは、アプリが比べる。

`tell` の決め方は、どの環境でも同じ。本番のほかでは送信そのものを止めているので、`line` と答えても届かない。

答えが届かなかった操作は、`GET /sent/:operation/:key`（組 `read`。`operation` は `approve`・`reject`・`move`・`cancel`・`create`・`adopt`・`hold`・`unhold`・`register`・`revise`・`rehold`・`profile`・`withdraw`・`close`・`reopen`・`attendance`・`visit_note`・`receive`・`undo_receipt`・`transfer`・`series`・`hours`）で、済んだかを聞ける。`{ ok, done: false }` か、予約なら `{ ok, done: true, booking, tell }`。何も変えない。予約の姿だけでは、ほかの人が後から変えたのか、よく似た別の予約なのかが分からないので、番号で答える。要求がまだ動いている間は `false` になりうるので、最後に送ってから 30 秒より後に聞く。番号は 24 時間残る。

| 経路 | 組 | ほかの本文 |
|---|---|---|
| `POST /bookings/:id/approve` | `answer` | `clashes?`（人に見せた重なりの `id`） |
| `POST /bookings/:id/reject` | `answer` | `reason?`（300 字まで） |
| `POST /bookings` | `answer` | `customerId`、`storeId`、`menuIds`（1〜12）、`start`、`quiet?` |
| `POST /series` | `series` と `answer` | 確認の本文と `seen`（046） |
| `POST /bookings/:id/move` | `change` | `start` |
| `POST /bookings/:id/revise` | `edit` | `start`、`menuIds`、`minutes`、`quiet?` |
| `POST /bookings/:id/transfer` | `transfer` と `change` | `storeId`、`start`、`seen`（045） |
| `POST /bookings/:id/cancel` | `change` | — |

- 040 の組 `edit` は `local` と `staging` だけ。予約の `revise` は、変えない欄も含めて開始・メニュー・施術時間を全部送る。店とお客様は固定。変更が無ければ 400 `invalid`。
- 開始は未来の 5 分きざみ。`menuIds` は順に 1〜12 個、重複不可。その店で有効か、すでに付いているものを選ぶ。`minutes` は片付けを含まない施術時間で、5〜235 分の 5 分きざみ。標準と違ってもよい。
- 新規の確定と開始変更の知らせは、`quiet: true` で今回の分を省く（真偽値、省略時は偽）。前の操作で送信待ちの知らせは残り、送信時点の開始時刻が載る。開始を変えない編集でも知らせない。どちらも再送・照会を含め `tell` は `none`。事前のお知らせは通常どおり。
- 編集の結果は予約なら `revise`、押さえなら `rehold` で聞く。組を閉じても照会できる。別人や別の対象への番号の使い回しは 409 `done`。

| 番号と `error` | 意味 |
|---|---|
| 409 `changed` | 見ていた版と違う。日時の変更では、後から送った同じ番号が断られて、この要求も止まったときにも返る（付いてくる `booking` と比べ、ほかの人が変えたとは決めつけない） |
| 409 `done` | もう済んでいる。または、この番号で、別のお客様の予約が入っている（入った後で、お客様の記録が別の方にまとめられたときも） |
| 409 `taken`・`double`・`blocked` | 埋まった・同じお客様の別の予約がある・予約を受けないお客様 |
| 409 `overlap` | 承認する時間に、見せていない重なりがある。`clashes` にいまの全部を付ける |
| 409 `no_line` | LINE に届かないので承認できない |
| 503 `line_unsure` | LINE に届くか確かめられず、この要求では何も変えていない。前に送った同じ番号の結果は、まだ分からない |
| 400 `closed` | 営業時間の外、休業、過ぎた時刻、返事の期限の後の承認 |
| 400 `invalid`、403 `forbidden`、404 `gone` | 形の誤り、できない操作、無い予約 |
| 503 `running`、500 | 結果はまだ分からない。同じ番号で送り直す |

### 名前だけの予定（037）

お客様の登録が無い時間を、題だけで押さえる。お客様には何も知らせない。成功は `{ ok, block }` で、`block` は `GET /desk` の `blocks` の 1 件と同じ形。その番号で作ったものが、もう消えていれば `null`。`sent` の答えは `{ ok, done: true, block }`。

| 経路 | 組 | `key` のほかの本文 |
|---|---|---|
| `POST /blocks` | `hold` | `storeId`、`start`、`end`、`label`（1 行。1〜120 字、UTF-16 の単位で数える） |
| `POST /blocks/:id/revise` | `edit` | `seen: { start, end, label }`、`start`、`end`、`label` |
| `POST /blocks/:id/cancel` | `hold` | — |

- 時刻は 5 分きざみ。始まりは `GET /desk` の `from` から `to` までの日。過ぎた時刻と、営業時間の外でもよい。長さは 2 日まで。
- 変更・取消は、`source` が `desk` のうち実際に管理画面かアプリで作った枠だけ。休業の写しは除く。無効にした席の予定は変更すると 400 `invalid`。取消はできる。
- `seen` には表示した値をそのまま送る。いまと違えば 409 `changed` と現在の `block`。題だけでも変更できる。表示した題のまま送れば伏せ字の原文が残る。変更が無ければ 400 `invalid`。

| 番号と `error` | 意味 |
|---|---|
| 409 `taken` | 時間の一部が埋まっている |
| 409 `done` | もう消えている |
| 409 `closure` | 終日の休業の写し。休業は、管理画面で変える |
| 400 `invalid` | 形の誤り、枠が 1 つに決まらない店、`desk` でないものを消そうとした |
| 404 `gone`、503 `running`、500 | 上の表と同じ |

### 手書きの予定を予約にする（038）

`POST /blocks/:id/book`（組 `adopt`）は、店の人が Google に書いた予定の枠（`source` が `google`）を、その始まりの時刻の予約にする。本文は `key`、`customerId`、`menuIds`（1〜12）、`seen: { start, end, label }`（人に見せた枠の姿。`GET /desk` の値のまま）、`tell?`（お客様に確定を知らせるか。省くと知らせない）。成功は `POST /bookings` と同じ `{ ok, booking, tell }`。`tell` を頼まなかったときの答えは、いつも `none`。

- 手書きの予定は Google に残り、予約に重なるメモになる（`memos` の `bookingId`）。予約より長い分は、同じ枠が押さえ続け、始まりが `booking.release` に縮んで `blocks` に出る。人が Google で消すと、どちらも無くなる。
- `bookingId` の付いた枠と、ほかの予約に一部が重なって残った枠（`memos` に同じ `url` のメモがある）は、予約にできない（409）。アプリは押せないようにする。
- 済んだ番号には、頼みの中身を直して送っても、その番号で作った予約をいまの姿で返す。

| 番号と `error` | 意味 |
|---|---|
| 409 `changed` | 見せた姿と違う。または、Google で消された・変えられた。新しい姿は、取り込みの後の `GET /desk` に出る |
| 409 `done` | もう予約になっている。`booking` にその予約を付ける |
| 503 `google_unsure` | Google に確かめられず、この要求では何も変えていない |
| 400 `invalid` | 形の誤り、ミニモの予約の写し、枠が 1 つに決まらない店 |
| ほか | `POST /bookings` と同じ |

### 初めてのお客様を登録する（039）

`POST /customers`（組 `register`）の本文は `{ key, name, kana?, phone?, seen? }` だけ。`key` は小文字の UUID。名前は前後の空白を除いて 1〜120 字、よみは 120 字まで（どちらも UTF-16 の単位で数える）。よみと電話番号は空欄可。電話番号は管理画面と同じ規則で確かめる。成功は `200 { ok: true, customerId }`。予約は別の番号で行う。登録ではだれにも知らせない。

- 未統合・未アーカイブの方で、空白を除いた名前か正規化した電話番号が一致し、未確認の方がいれば `409 { ok: false, error: "similar", matches: [{ id, name, kana, phoneTail }], more }`。電話番号は末尾 4 桁だけ。よみ・番号がなければそれぞれ `null`。
- 別の方として登録するときは、新しい `key` と、確認した全員の顧客番号の配列 `seen`（20 件まで）を送る。一致が増えたら再確認。20 件を超えると先頭 20 件と `more: true` を返し、登録できない。
- `GET /sent/register/:key`（組 `read`）は `200 { ok: true, done: false }` または `200 { ok: true, done: true, customerId }`。済んだ番号で登録を送り直すと、本文が入力規則を満たしていれば、内容を変えても同じ顧客番号を返す。アプリは `GET /customers/:id` で確かめ、内容が違うときや 404 `gone` のときは自動で選ばない。
- 共通の断りに加え、権限変更は 403 `forbidden`、操作番号の不整合は 409 `done`、処理中は 503 `running`、失敗は 500 `failed`。最初の送信から 23 時間たったら再送も成否の判断もやめる（番号の期限は、送り直しても延びない）。

### お客様の情報を直す・登録を取り消す（041）

組 `profile` が閉じているときや、管理画面でアーカイブした方の詳細を表示するときは、`can` は両方とも `false`。前の版の応答に `can` がなければ、どちらも使えない。統合済みの方とアプリで登録を取り消した方の詳細は 404 `gone`。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /customers/:id/edit` | `{ key, was, set, seen? }` | `GET /customers/:id` と同じ |
| `POST /customers/:id/withdraw` | `{ key }` | `{ ok: true, customerId }` |

- `was` は開いたときの値そのまま、`set` は保存する値。同じ 1〜5 欄を入れる。名前とよみは `customer.name`・`customer.kana`、電話は `phone`、メモとアレルギーは `notes.memo`・`notes.allergy` から取る。例は `{"was":{"memo":null},"set":{"memo":"追記"}}`（`key` は省略）。
- `name` は 1〜120 字、`kana` は 120 字、`memo` は 1,000 字まで（UTF-16 の単位で数える）。前後の空白を除く。`allergy` は空白を除く前に 2,000 字まで。`phone` は登録と同じ規則で、伏せ字は不可。名前以外は `null` で消せる。空欄も `null`。保存値が変わらない欄や未知の欄は 400 `invalid`。特定できるときは `field` を付ける。
- 1 欄でも `was` と違えば全体を止め、409 `changed` に競合した欄名の配列 `fields` と `current: { name, kana, phone, memo, allergy }` を付ける。変える名前・電話がほかの方と一致したときは 039 と同じ 409 `similar` と `seen`。電話の変更で予約時間が重なると 409 `double`。
- 取消できるのはアプリで登録して 24 時間未満の有効な方。登録した人以外でもよい。予約・来店・LINE 連携・統合先のいずれかに該当すると 409 `linked` に `reason`（`booking`・`visit`・`line`・`merge`）が付く。取消済みの予約、無効な来店、ブロック済みの連携も数える。対象外の登録は 403 `forbidden`、期限は 409 `too_late`、利用停止中は 409 `blocked`、アーカイブ済みは 409 `done`。復元は管理画面で行う。
- `GET /sent/profile/:key`・`GET /sent/withdraw/:key` は、本人の成功に限り上表の答えに `done: true` を加える。編集後の詳細は照会時点のもの。取消や統合などで詳細が非表示なら `{ ok: true, done: true, customerId }` だけを返す。未確認は `{ ok: true, done: false }`。同じ操作番号の再送は 039 と同じ。別人・別の対象への使い回しは 409 `done`。取消後も登録番号の成功は残る。

### 店の休業（042）

組 `closure` は `local` と `staging` だけ。複数店を休みにするときは、店ごとに別の番号で送る。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /closures` | `{ key, storeId, start, end, label? }` | `{ ok: true, closureId, closure, keptCount: 0 }` |
| `POST /closures/:id/cancel` | `{ key }` | `{ ok: true, closureId, closure: null }` |

- 作成は予定の表示範囲内。開始を含み、終了を含まない。両端は UTC の `YYYY-MM-DDTHH:mm:ss.sssZ`、5 分単位。終日は日本時間の 0 時から翌日の 0 時まで。終了が現在以前なら 400 `closed`。理由は文字列で前後の空白を除き 500 字まで。省略・空欄なら `null` を返す。
- 確定・承認待ちが片付けを含めて重なると 409 `booked` と `bookings: Booking[]`。各 `id` で予約詳細を開ける。ミニモの確定予約が重なるときも 409 `booked`。該当する枠を `GET /desk` と同じ形の `blocks` に入れ、ミニモだけなら `bookings` は空にする。ミニモで動かした予約が新しい時間を押さえている途中なら、`blocks` の時間は元のままで、閉める時間と重ならないことがある。Google に手で書いた予定（ミニモの予約の写しも含む）は数えないので、その時間も閉められる。
- 全区間がすでに休業なら 409 `covered` と `closures: Closure[]`。返す一覧のいずれかが 1,000 件を超えれば 500 `incomplete`。
- 取消は管理画面とアプリで作った通常休業だけ。外部予定との連動は 409 `linked`、すでに消えていれば 409 `done`。処理中に店・期間・理由が変われば 409 `changed` と現在の `closure`。
- 作成は `GET /sent/close/:key`、取消は `GET /sent/reopen/:key`。本人の成功には上表の答えと `done: true`、未確認なら `{ ok: true, done: false }`。組を閉じても照会できる。再送・照会は現在の休業を返し、取消後も番号は残り `closure` は `null`。別人・別の店・別の休業への番号の使い回しは 409 `done`。

### 断りの細かい決まり

アプリからの承認は、LINE の確認後、書き込みの中でも未提示の重なりを 409 `overlap` で断る。`clashes` の省略は空の配列と同じ。期限は、要求が届いた時刻で見る。ただし、返事の期限が施術の開始より前のときは、LINE の答えの後にもう一度見るので、待っている間に過ぎると 409 `done` になる。

日時の変更は、断ったら、先に送った同じ番号の要求がまだ動いていても、もう効かない（その要求が、まだ操作の記録を書いていない一瞬を除く。変われば、次の `GET /desk` に出る）。断るときも、分かれば `booking`（いまの状態）を付ける。500 は、済んだ後で答えだけを作れなかった場合もある。

## 来店・施術記録・キャンセル料（043）

組 `visit` は `local` と `staging` だけ。開いている間、予定・予約詳細・休業の競合などの `Booking`（確定・来店済み・来店なし）に `attendance, hasVisitNote`、顧客詳細の `past[]` にさらに `visitId`（無ければ `null`）が付く。予約詳細には `attendance, attendanceActions, visit, fee, canWriteNote, canReceive` が付く。既存の `status` と `can` は変えない。

- `attendance` は `unrecorded`、`checked_in`、`completed`、`no_show`。チェックインだけなら実績は未確定。
- `visit` は有効な来店の `{ id, visitedAt, note, noteVersion }` か `null`。来店日時は予約の開始。本文は予定・顧客履歴・操作の照会には含めない。
- `fee` は `{ version, unpaidAt, receivedAt, state }`。日時が無ければ `null`。状態は `none`、`unpaid`、`received`、`cleared`（来店なしで未納が消え、受取を確認できない）。`feeVersion` には画面で見た `fee.version` を送る。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /bookings/:id/attendance` | `{ key, version, action, feeVersion }` | `{ ok, booking, attendance, visitId, fee, appliedVersion, tell: "none" }` |
| `POST /bookings/:id/visit-note` | `{ key, version, visitId, expected, note }` | `{ ok, bookingId, visitId, noteVersion }` |
| `POST /fees/search` | `{ after?: { unpaidAt, id } }` | `{ ok, items, next }` |
| `POST /bookings/:id/receive` | `{ key, version, feeVersion, unpaidAt }` | `{ ok, bookingId, fee, receiptId }` |
| `POST /bookings/:id/undo-receipt` | `{ key, version, feeVersion, receiptId }` | `{ ok, bookingId, fee }` |

- `attendanceActions` のうち 1 つを送る。確定から `no-show`、来店済みから `correct-no-show` は開始時刻から。確定から `complete`、来店なしから `restore-completed` は施術終了時刻 `end` から。確定には戻せない。来店済みへ直すと未納が消え、再び来店なしにすると受取歴にかかわらず未納になる。
- `expected` は開いたときの本文で `null` でも必須。`note` は前後の空白を除いて UTF-16 で 2,000 字まで。空欄と `null` で消す。記録や受取で予約版は変わらない。
- `items` は全期間・全店の `{ bookingId, version, storeId, start, end, customer: { id, name }, menus, fee, canReceive }` を未納日時・予約番号の昇順に 200 件まで。続きは `next` を `after` に送る。終わりは `null`。来店なし以外の未納も残し、受取は不可。
- 「受け取った」の直後に、本人の同じ予約の最後の受取だけを取り消せる。受取番号の期限内で、予約・未納が変わっていなければ、元の未納日時を戻す。決済・返金・通知はしない。
- 照会は順に `attendance`、`visit_note`、一覧は対象外、`receive`、`undo_receipt`。本人の成功は表の答えに `done: true` を足す。`appliedVersion` と `receiptId` は操作時のもの。予約・来店・未納は現在の状態。組を閉じても照会できる。
- 再送・照会で有効な来店がなければ `visitId` と `noteVersion` は `null`。予約の完全削除後も成功した操作の `bookingId` と適用版・受取番号は残り、表の `booking`、`attendance`、`fee` は `null` になる。
- 時刻前は 400 `closed`、来店前の記録は 409 `no_visit`、無効な来店は 404 `gone`、処理済みは 409 `done`。競合は 409 `changed` と現在の `booking, attendance, fee`、記録なら `visit` も返す。受取を戻せない場合は 409 `receipt_changed`。

### 店替え（045）

組 `transfer` は `local` と `staging` だけ。確認にも確定にも `change` が必要。来店前で開始が未来の確定予約を、別の店へ移す。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /bookings/:id/transfer-preview` | `{ version, storeId, start }` | `{ ok, menuIds, currentMinutes, minutes, end, release, prices, seen, tell: "none" }` |
| `POST /bookings/:id/transfer` | `{ key, version, storeId, start, seen }` | `{ ok, booking, tell: "none" }` |

- `start` は UTC の `YYYY-MM-DDTHH:mm:ss.sssZ`、未来の 5 分きざみ。確認では枠を取らない。移動先の有効な枠が一つに決まらない場合や、同店または同じ Google カレンダーを使う店への移動は、確認・確定ともに 400 `invalid`。
- 予約時の分類込みの名前を順に照合する。写しがない予約は主施術を使う。対応する有効な施術がない、複数ある、同じ施術に重複する、時間の上限を超える場合は 409 `menu`。
- `currentMinutes` は元の予約の施術分、`minutes` は移動先の組合せの標準分。どちらも片付けを含まない。短くなる場合も `minutes` で確定する。`end` は `start` から `minutes` 分後、`release` はその 5 分後。
- `prices` は `menuIds` と同順の `{ from: string | null, to: string | null }[]`。両店の現在の表示で、登録した料金表示を優先し、なければ組合せを反映した金額、未登録は `null`。移す前に料金を確認する。
- `seen` は確認内容の照合値（小文字 16 進 64 字）。そのまま確定に渡す。版や照合値が違えば 409 `changed` と現在の予約。旧予定の同期中や台帳の不一致は 409 `syncing`。片付けまでの枠・メモとの重なりは 409 `taken`、同じお客様は 409 `double`、利用停止は 409 `blocked`、時間外と休業は 400 `closed`。
- 予約番号は同じ。店替えの LINE は送らない。`quiet: true` と同じく、前の操作で送信待ちの知らせは残り、送信時点の店と開始時刻が載る。事前の案内は新しい予約内容で続く。
- 送り直しと `GET /sent/transfer/:key` は本人の成功だけを現在の予約と `tell: "none"` で返す。別人や別の予約への番号の使い回しは 409 `done`。組を閉じても `read` で照会できる。

### 次回をまとめて予約する（046）

確認と確定には組 `series` と `answer` が必要。`series` は `local` と `staging` だけで開く。

| 経路 | 本文 | 成功 |
|---|---|---|
| `POST /series/preview` | `{ customerId, storeId, menuIds, first, weeks, count, changes?, quiet? }` | `{ ok, items, tell, seen }` |
| `POST /series` | 確認の本文に `key` と `seen` を追加 | `{ ok, bookings, tell }` |
| `GET /sent/series/:key` | なし。組 `read` | `{ ok, done: false }` または `{ ok, done: true, bookings, tell }` |

- 登録済みの顧客、枠が一つに決まる店、有効な施術 1〜12 個を全回で共用。`first` から `weeks`（整数 1〜8）週ごとに初回を含め `count`（整数 2〜4）件。2 週ごとに 3 件なら `weeks: 2, count: 3`。
- `changes` は `{ index, start }[]`。初回が 1。同じ回の重複指定は不可。指定した回だけを替え、後の回は元の `first` を基準にする。開始は UTC の `YYYY-MM-DDTHH:mm:ss.sssZ`、未来の 5 分きざみ。日本の今日から 26 週後の当日まで。逆順と片付けまでの重なりは不可。
- 確認では枠を取らない。`items` は順に `{ index, start, end, release, reason?, alternatives }`。入る回の候補は空配列。入らない回は `closed`（時間外・休業）、`taken`（枠の重なり）、`double`（顧客・電話の重なり）。候補は同日、前日、翌日の順で元の時刻に近い開始を計 3 件まで。同差なら早い順。
- `seen` は小文字 16 進 64 字の照合値。条件や知らせ方が変われば 409 `changed`、利用停止は 409 `blocked`。409 `taken`・`double` と営業時間外・休業の 400 `closed` には調べ直した `items` を付ける。1 件でも入らなければ全件を戻す。
- 確定の LINE は一意の連携先に一覧を 1 通。`quiet: true` または `tell: "none"` なら作らない。事前のお知らせは各回に残る。`tell` は確定時の見込みで、到達を表さない。
- 同じ本人・顧客・店での再送と、本人の照会は、確定順の現在の `Booking` 配列と確定時の `tell` を返す。別人・別顧客・別店舗への番号の使い回しは 409 `done`。組を閉じても照会できる。

### 営業時間と月別集計（047）

組 `hours` と `stats` はそれぞれ `local` と `staging` だけで開く。

| 経路 | 組 | 本文 | 成功 |
|---|---|---|---|
| `POST /stores/:id/hours/read` | `hours` | `{ date }` | `{ ok, week, override: null, closures: Closure[] }` |
| `POST /stores/:id/hours` | `hours` | `{ key, weekday, was, set }` | `{ ok, storeId, weekday, current }` |
| `GET /sent/hours/:key` | `read` | なし | `{ ok, done: false }` または `{ ok, done: true, storeId, weekday, current }` |
| `POST /stats/month` | `stats` | `{ month: "YYYY-MM" }` | `{ ok, month, asOf, stores }` |

- `week` は日曜 0 から土曜 6 までの 7 要素。各要素は開店順の時間帯の配列。未登録は空配列。時間帯は `{ opensAt, closesAt, closed }`。時刻は同日内の `HH:mm` で開店が閉店より前。`closed` は真偽値。休みにしても登録済みの時刻は保つ。
- `date` は休業を調べる日。指定した店でその日に重なる休業を返す。日付で営業時間を変更することはできない。
- `weekday` は整数。`was` は見たときの `week[weekday]`、`set` は時間帯 1 件、`current` は現在のその曜日の配列。複数時間帯なら 409 `multiple`、見た値と違えば 409 `changed`。どちらにも `current` を付ける。
- まだ終わっていない承認待ち・確定の予約やミニモの確定枠が、片付けを含めて新たにはみ出せば 409 `booked`。042 と同じ `bookings` と、該当すれば `blocks` を返す。休業や競合の一覧が 1,000 件を超えると 500 `incomplete`。店が無ければ 404 `gone`。
- 同じ本人・店・曜日の再送と本人の照会は現在の時間帯を返す。別人・別店舗・別曜日への番号の使い回しは 409 `done`。`hours` を閉じても照会できる。
- `asOf` は要求時刻。`stores` は各店の `{ storeId, bookings, visits, noShows, cancelled, newCustomers, returningCustomers, openMinutes, usedMinutes, estimated }` の配列。日本時間の開始月で、確定・来店済み・来店なしを予約数に含める。来店なしは別にも数える。
- `cancelled` は `{ shop, customer }`。日本時間の予約開始予定月で店側と顧客側のキャンセル件数をそれぞれ返す。該当なしは 0。却下・期限切れの申込みは含めない。
- 来店数は手入力を含む有効な来店記録の件数。チェックインだけの予約と無効な記録は含めない。人数は同店同月に 1 人 1 回。全店を通じた初回の来店を含めば新規、ほかは再来。
- 営業分数は現在の曜日設定から休業を引く。当月以前は `estimated: true`。使用分数は未来分を含む確定・来店済みの開始から片付け終了までのうち営業中の部分。重なりは 1 回だけ。稼働率は使用分数を営業分数で割って表示し、営業 0 分は「—」。
