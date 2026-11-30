# Research: 同じ電話番号のお客様の予約になることを確認画面で知らせる

調査基点: `4d919e6`（公開 source の main）。

## R1. 照会の経路

- **Decision**: `POST /api/admin/customers/phone-match`。電話番号は JSON の本文 `{ "phone": "..." }` だけで送る。
- **Rationale**: 電話番号を URL に入れると、ブラウザの履歴・Access の記録・エラー報告の URL に残る。`src/index.ts` の `shouldExpireBeforeFetch` は `/api/admin/reservations` と `/api/admin/reservations/*` の要求の前に、期限切れの仮押さえの掃除（書き込み）を走らせるので、読むだけの照会はその外に置く。顧客の経路の下に置くと、隣の顧客の経路と同じ認証・店舗の確認の並びになる。`POST /customers/:id` は無いので、動的な経路とぶつからない。
- **Alternatives considered**: `GET ...?phone=`（電話番号が URL に出るので不採用）。`/api/admin/reservations/` の下（照会のたびに掃除の書き込みが走るので不採用）。作成の API に試しの指定を足す（冪等キー・書き込みの経路・回数の制限と混ざるので不採用）。

## R2. 作成と同じ判定を使う

- **Decision**: `src/admin/reservation-create.ts` の中で次のように整え、作成と照会の両方から使う。
  - `resolveNewCustomerByPhone(db, phone, admin)`: 引数を予約の要求から電話番号の文字列に変える。施錠に使う `phoneHash` の導出（見つかった行の値、無ければ入力の番号の値）も中に移す。電話番号の読み替え・要約値・`phone_hash` での選び方（ブロック中を先、有効を先、古い順、統合元を除く）・アーカイブ済みの扱い・staff の自店舗の判定は、今のまま 1 か所。
  - `isBookingBlocked(db, existingCustomer, phoneHash)`: 作成の 2 つのブロックの判定（見つかった行がブロック中、または同じ番号のどれかの行がブロック中）を 1 つの関数にまとめる。作成では今の位置（冪等の再送の判定の後）で呼び、どちらも今と同じ `customer_blocked` を返す。
  - 受け付けない番号: 作成と同じ `isAcceptedPhoneForWrite` を呼ぶ。照会では、お客様を探す前に確かめる（打ち間違いの番号で顧客の行を読まない）。作成はこれを冪等の再送の判定の後に確かめるので、`resolveNewCustomerByPhone` の中には入れない。
  - 新しい `previewNewCustomerByPhone(db, admin, phone)`: 電話番号の形（`isAcceptedPhoneForWrite` まで）を確かめてから、`resolveNewCustomerByPhone` と `isBookingBlocked` を通し、作成がそのお客様を使うときだけ表示名を返す。
  - 照会に含めない判定（作成だけが行う）は [data-model.md](./data-model.md) の「照会の答え」の規則にまとめる。
- **Rationale**: 規則の写しを作らない（FR-002）。照会の答えが作成の結果と違う状態を、構造で起きないようにする。
- **Alternatives considered**: 照会用に SQL を書き直す（写しになるので不採用）。`createAdminReservation` を試しの指定で途中まで走らせる（冪等の再送・店舗・メニュー・担当の枠・時刻・営業時間のような、お客様と関係ない判定で答えが変わり、書き込みの経路に読むだけの分岐が入るので不採用）。

## R3. 認可と範囲

- **Decision**: `authenticateAdminWithDb(c, ADMIN_PRIVATE_HEADERS)` で認証し、`staffHasStore` を満たさない staff は 403（`GET /customers` と同じ）。staff の範囲は認証で決まる店舗（`admin.store_id`）だけで決まり、本文から店舗を受け取らない。owner / system_admin は統合されていない全てのお客様が対象（作成と同じ）。
- **Rationale**: 予約作成は全ての役割が使える。staff は全桁の電話番号で自店舗の顧客を検索でき、名前も見える。照会の答えはその範囲を超えない。

## R4. 回数の制限

- **Decision**: 新しい制限は作らない。`POST` なので、`authenticateAdminWithDb` の中の、管理画面の送信の制限（利用者ごとに 10 分で 300 回）に入る。
- **Rationale**: 顧客の検索（`GET`）は制限が無い。照会はそれより強い制限に入る。制限に当たったときの 429 は、画面で「確認できませんでした」として扱う。

## R5. 監査とログ

- **Decision**: 監査の記録を書かない。ログを書かない。
- **Rationale**: spec の Clarifications 3。未処理の例外は今の `app.onError` が分類だけをログに残し、Sentry は `sendDefaultPii: false` と、要求の本文の消去（`scrubSentryRequest`）を通る。

## R6. 応答の形

- **Decision**: 成功は `200 { ok: true, existingCustomer: { displayName } | null }`。電話番号が無い・長すぎる・読み替えられない・作成が受け付けない形は `400 { ok: false, reason: "invalid_request" }`（作成と同じ理由）。ブロック中・該当なし・アーカイブ済み・他店舗は、どれも `existingCustomer: null` の同じ答え。詳しくは [contracts/phone-match-api.md](./contracts/phone-match-api.md)。
- **Rationale**: お客様の ID・電話番号・ブロックの有無を返さない（FR-004・FR-012）。新しい理由の文字列を足さない。

## R7. 画面の照会

- **Decision**: `useCustomerPhoneMatch(phone)` を `admin-app/src/hooks/use-customers.ts` に置く。TanStack Query の `useQuery` で、キーは `["customer-phone-match", phone]`、`enabled` は電話番号があるときだけ、`retry: false`、`gcTime: 0`（閉じた後に答えを残さないので、開くたびに照会し直す）、`staleTime: Infinity`（答えが届いた後は、開いている間に照会し直さない）。照会は TanStack Query の `signal` を付け、読むだけの `POST` として送る（`api.post` の `{ signal, read: true }`）。作成パネルは、確認画面が「新規のお客様」の送る内容を持っている間だけ、その電話番号を渡す。画面の「照会中」は `isPending`（確かめた答えがまだ無い。通信が止まって待っている間を含む）、「失敗」は `isError` で決める。ただし、照会が 400（作成自身が断る形の電話番号。`ApiError` の status 400）で答えたときは、失敗の行を出さず（FR-005、contracts/ui-confirmation.md）、通信が戻っても照会し直さない（`refetchOnReconnect` で 400 を除く）。
- **Rationale**: 答えはキーの電話番号と必ず対になるので、閉じて番号を直したときに前の答えを出さない（FR-008）。`gcTime: 0` で、閉じた後に答えを残さない。`signal` を使うので、照会中に閉じると照会を取り消す（使わないと、閉じても照会が残り、同じ番号で開き直した確認画面が前の照会の終わりを待つ）。`staleTime: Infinity` で、答えが届いた後は、通信が戻ったときなどにも照会し直さず、確認画面は開いた時点の答えを出す（spec の Edge Cases と Assumptions。既定の `staleTime` のままだと、開いて 30 秒を過ぎた後の再接続で照会し直す）。答えの無いまま失敗した照会（400 の答えを除く）は、通信が戻ると TanStack Query の既定（`refetchOnReconnect`）でもう一度照会し、届いた答えを出す（失敗の行のままにしない。開いた後に届いた答えは、FR-009 のとおり読み上げで伝わる）。`read: true` は、照会そのものが何も書き込まない（FR-013）ので、書き込み用の 30 秒の時間切れと「結果が分からない」の扱いをやめ、読み込みの 15 秒の時間切れにする。キーを `customers`・`reservations` の外に置き、ほかの操作の取り直しで照会し直さない。`useQuery` の失敗は、全体のトーストを出さない（`useMutation` は、`onError` の無いものに全体のトーストを出す）。
- **Alternatives considered**: `useMutation`（全体のトーストを止める指定と、閉じたときの取り消しが要り、古い答えを手で捨てることになるので不採用）。`useEffect` で直接呼ぶ（キーが与える対応づけを自分で書くことになるので不採用）。

## R8. 読み上げ

- **Decision**: 行は確認画面の説明（`AlertDialogDescription`）の中に `<output>`（暗黙の役割は status）で置く。「新規のお客様」の確認画面では、行が空でも要素を置いたままにする。
- **Rationale**: 開いたときは説明として読まれ、開いた後に答えが届いたときは、置いたままの通知の要素の変化として読まれる。作成パネルの今の通知欄（`<output>`）と同じ形。

## R9. 文言

- 一致: 「同じ電話番号の〇〇様の予約になります」（オーナーの例のまま。「お客様」の欄もその名前）。
- 照会中: 「同じ電話番号のお客様がいるか確認しています…」
- 失敗: 「同じ電話番号のお客様がいるか確認できませんでした。登録済みの番号なら、そのお客様の予約になることがあります。」
- 一致しない: 行なし（今の確認画面のまま）。「新しいお客様として登録します」とは言わない（ブロック中の番号では確定が失敗するため）。
