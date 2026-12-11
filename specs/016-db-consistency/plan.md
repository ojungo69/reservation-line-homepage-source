# Implementation Plan: データの整合を DB で守る（時刻の比較の規約、予約メニューの正本、ロックの owner）

**Branch**: `016-db-consistency` | **Date**: 2026-12-10 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/016-db-consistency/spec.md`

## Summary

「#623（非公開）」の残りの作業を、3 つの独立した story に分けて出す。お客様に見える変更は無い。表は作り直さず、本番の行は書き換えない。

- **User Story 1（時刻の規約、#623（非公開）の C、migration なし）**: 時刻の列を ISO の列と legacy の列に分け、legacy の列の比較は両辺を `datetime()` で包む。分類と規約は試験（`test/db-consistency-guards.test.ts`）が schema から作り、`src` と `0064` より後の migration の SQL を調べる。今の `src` の 9 か所を包む。
- **User Story 2（メニューの正本、#623（非公開）の A、migration `0066`）**: `reservation_services` を正本にする。`reservation_services` に AFTER trigger を 2 つ足し、0 番の行が `reservations.service_id` と違う書き込みを止める。`src` と運用の監視は変えない。
- **User Story 3（ロックの owner、#623（非公開）の B、migration `0067`）**: `slot_locks` と `customer_time_locks` に、持ち主が存在すること、持ち主が変わらないこと、ロックが残る予約を消せないことを守る trigger を 5 つ足す。`src` は変えない。非公開側で運用の監視（`orphaned_block_lock`）を足す。

PR は、文書（この spec）の後、story の順に 3 つ。それぞれが、公開側の PR、非公開側の採用、staging の配備と確認、本番への昇格を別に行う（憲法 I・V）。

## Technical Context

**Language/Version**: TypeScript（Cloudflare Workers）、Node 24（試験と build）

**Primary Dependencies**: Hono、D1（SQLite）。新しい依存は足さない。

**Storage**: D1。`reservations`、`reservation_services`、`slot_locks`、`customer_time_locks`、`external_blocks`、時刻の列を持つ各表。

**Testing**: vitest。`node:sqlite` で migration を順に当てる試験（`test/migration-*.test.ts`、`test/hot-path-indexes.test.ts` と同じ形）と、workerd の D1 で実行する試験（`test/*.worker.test.ts`、`vitest.worker.config.ts`）。

**Target Platform**: Cloudflare Workers（D1 の trigger は D1 の SQLite で動く）

**Project Type**: web-service（Worker）と管理画面。今回は DB と、Worker の SQL の比較だけ。

**Performance Goals**: trigger は、追加・更新のたびに、主キーまたは索引での存在確認を 1〜2 回だけ行う（`slot_locks` の追加で `reservations` か `external_blocks` の主キー、予約の削除で `slot_locks`・`customer_time_locks` の `(owner_type, owner_id)` の索引）。包んだ比較は、待ち行列の取り出しで `status` の前置の検索を保つ。

**Constraints**: D1 は、50 バイトを超える `LIKE`・`GLOB` のパターンを拒否する（workerd も同じ。`node:sqlite` は拒否しない）。新しい SQL は workerd の D1 で実行し、パターンは 50 バイト以下にする。migration に `BEGIN`・`COMMIT` を書かない。trigger は無効にできない（戻すには、`DROP TRIGGER IF EXISTS` の新しい migration と配備）。

**Scale/Scope**: trigger 7 つ、包む比較 9 か所、migration 2 つ、試験の追加と fixture の修正。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめたこと | 結果 |
|---|---|---|
| I. 本番を壊さない | 3 つの story を別々の PR・採用・staging・昇格で出す。US2 と US3 の trigger を同じ staging の配備に入れない。trigger は無効にできず、切り替えの後ろに置けないので、代わりの関門を置く: (a) 非公開側の本番の読み取りの事前の確認（ロックの持ち主の件数がすべて 0 など）、(b) trigger が入った staging で、全部の書き込みの経路を画面から通す、(c) 昇格の直前の再確認、(d) 昇格の後の確認（trigger の有無、Sentry）。新しい画面と書き込みの経路は作らず、お客様に届く文言も変えない。理由は Complexity Tracking に書く。 | 合格（Complexity Tracking） |
| II. 計画してから作る | spec → plan → tasks の順。曖昧な点は spec の Clarifications に記録した（技術的に決められるものだけで、オーナーに新しく聞くことは無い）。本番の行の書き換えが要る修復は、範囲外として Assumptions に書いた。 | 合格 |
| III. 公開と非公開を分ける | migration、試験、`src` の比較は公開 source。本番の件数、運用の監視（`orphaned_block_lock`）、ADR、migration の採用は非公開側だけ。公開側の文書と PR に、Secret、お客様の情報、本番の件数、店舗固有の値を書かない（憲法 III）。非公開側の作業は「（非公開）」の印を付けて、手順の要点だけを書く（spec 015 と同じ）。issue は「#623（非公開）」と呼ぶ。 | 合格 |
| IV. データを守る | 本番の行を書き換えない（trigger を足すだけ）。事前の確認は読み取りだけ、結果は件数だけで、非公開の ADR と issue にだけ残す。本番の書き込みが要る修復は範囲外で、オーナーが決めたときだけ行う。commit の名義は noreply。 | 合格 |
| V. migration の互換 | `0066`・`0067` は `CREATE TRIGGER` だけで、前の Worker と互換（既存の行を検査せず、書き込みの順は、設計の検証と staging の通しで確かめる）。1 つの PR に 1 つ、`src` の変更とは別の PR。番号は main の最新（`0065`）の次。公開 #38（draft、spec 014）は `0062` を足しているが、main の `0062` は使用済みで、spec 015 の計画も `0066` 以降へ番号を変えるとしていた。この spec が `0066` と `0067` を使い、T051 の索引が `0068`（`CREATE INDEX IF NOT EXISTS` だけ）を使うので、#38 は `0069` 以降へ変える。適用済みの migration は編集しない。戻し方は新しい `DROP TRIGGER IF EXISTS` の migration。 | 合格 |
| VI. 試験と証拠 | 新しい振る舞いの試験は、変更前のコードで失敗する（規約の試験は今の `src` で 9 か所、migration の試験は migration の前）。`src/admin/recurring-commit.ts` の包みは、規約の試験の `src` の走査を変更前の証拠にする。既存の試験の期待値は弱めない（fixture の順の修正だけ）。型検査・試験・build・knip を通し、新しい SQL は workerd の D1 でも実行する。 | 合格 |
| VII. 認可と安全な書き込み | 管理画面の認可、`adminWriteGuard`、版と冪等キーは変えない。trigger は、書き込みの batch の中で効き、batch ごと失敗させる。新しい経路も、旧 API への fallback も作らない。 | 該当なし |
| VIII. 画面の品質 | 画面を変えない。 | 該当なし |

**Post-design 再確認**: 設計の後も同じ。Complexity Tracking の 1 件だけが、原則 I の代わりの関門。

## Project Structure

### Documentation (this feature)

```text
specs/016-db-consistency/
├── plan.md              # この文書
├── research.md          # 決めたことと理由
├── data-model.md        # 時刻の列の分類、trigger、持ち主の不変条件
├── quickstart.md        # 確かめ方、事前の確認の SQL、staging の通し
├── checklists/
│   ├── requirements.md  # spec の品質の点検
│   └── data-integrity.md # 本番の trigger、migration、比較の規約の点検（/speckit-checklist）
└── tasks.md             # /speckit-tasks で作る
```

外部に公開する API・画面・形式は変えないので、`contracts/` は作らない。

### Source Code (repository root)

```text
migrations/
├── 0066_reservation_primary_service_guard.sql   # User Story 2: AFTER trigger 2 つ
└── 0067_lock_owner_integrity.sql                # User Story 3: trigger 5 つ

src/
├── google/import-sync.ts                # User Story 1: カレンダーのずれの件数を包む
├── google/calendar-sync.ts              # User Story 1: 取り出しの 2 か所を包む
├── notifications/daily-ops-summary.ts   # User Story 1: 2 か所を包む
├── line/notifications.ts                # User Story 1: 取り出しの 3 か所を包む
└── admin/recurring-commit.ts            # User Story 1: 1 か所を包む

test/
├── db-consistency-guards.test.ts                  # US1: 規約の試験、US2: 書き手の静的な試験
├── helpers/hot-path-indexes.ts                    # US1: 取り出しの実行計画と Q9 の問い合わせ
├── google-calendar-import.test.ts                 # US1: ずれの件数
├── notifications-daily-ops-summary.test.ts        # US1: 日次のまとめ
├── line-notifications-fifo-eligibility.test.ts    # US1: 送る順
├── google-calendar-sync.test.ts                   # US1: 待ち時間
├── migration-reservation-primary-service.test.ts  # US2: migration の試験
├── migration-lock-owner-integrity.test.ts         # US3: migration の試験
├── helpers/lock-owner.ts                          # US3: 持ち主を作る補助
├── db-integrity-triggers.worker.test.ts           # US2・US3: workerd の D1 で 7 つの trigger を実行
└── （fixture の修正）                               # US2: 4 ファイル、US3: 16 ファイル（tasks.md）
```

**Structure Decision**: 既存の 1 つの Worker の構成のまま。新しいファイルは、migration 2 つ、試験 4 つ、補助 1 つ。

## PR の分け方と順

| 順 | PR | 内容 | migration | 非公開側 |
|---|---|---|---|---|
| 0 | spec の PR | この文書だけ | なし | ADR-0005 と、ADR-0003 の指し先、`docs/README.md`、`CLAUDE.md` の Active feature（文書だけ、同じ時期） |
| 1 | User Story 1 | 規約の試験、4 つの振る舞いの試験、9 か所の包み、取り出しの実行計画の試験 | なし | `src` だけの採用、試験の overlay の移植、gated の昇格、昇格前に PF5〜PF8 を再確認 |
| 2 | User Story 2 | `0066`、migration の試験、静的な試験、fixture の修正、workerd の試験 | `0066` | migration だけの採用（上限 66→67）、staging の通し、昇格 |
| 3 | User Story 3 | `0067`、migration の試験、補助、fixture の修正、workerd の試験 | `0067` | 運用の監視の PR を先に昇格、scratch の全試験、採用（上限 67→68）、staging の通し、PF1 の再確認、昇格 |

- 非公開側の採用は、公開の merge commit を 1 つずつ、merge の順に。US2 の昇格が終わるまで、US3 の採用は staging に出さない。
- US3 の PR を公開 main にマージするのは、昇格の直前の PF1 が本番ですべて 0 のときだけ。
- 非公開側の作業（採用、運用の監視、ADR、運用の文書）は、`tasks.md` の「（非公開）」の phase に書く。

## Complexity Tracking

| 違反 | 理由 | 代わりの案 |
|---|---|---|
| 憲法 I「新しい書き込みの経路は、staging だけで有効になる切り替えの後ろに置く」を、DB の trigger では満たせない | trigger は、入れた時点で、すべての書き込みに効く。D1 では無効にできず、環境変数や Worker の切り替えの後ろに置けない。新しい書き込みの経路は作らないが、既存の書き込みを止めうる。 | 4 つの関門（事前の確認、staging で全部の書き込みの経路を通す、昇格直前の再確認、昇格後の確認）。US2 と US3 を別々の配備にし、戻し方（`DROP TRIGGER IF EXISTS` の migration）を先に用意する。切り替えの後ろに置く案は、trigger が全部の書き込みに効くので、効かない状態を作れず、採らない。 |
