# Implementation Plan: 通知の記録を 90 日で消す（日次の保持の掃除）

**Branch**: `015-notification-retention` | **Date**: 2026-12-10 | **Spec**: [spec.md](spec.md)

**Input**: Feature specification from `specs/015-notification-retention/spec.md`

## Summary

日次の保持の掃除（`src/retention-sweep.ts` の `runRetentionSweepPhase1`）の最後に、通知ジョブを消す規則を 1 つ足す。消すのは、送信済みで最後の更新から 90 日を超えたジョブと、失敗のうち確認済みで、最後の更新と最後の確認の両方から 90 日を超えたジョブ。送信の試行の記録（`notification_logs`）は外部キーの `ON DELETE CASCADE` でジョブと一緒に消える。連鎖の削除が試行の記録を毎回全件読まないよう、`notification_logs(notification_job_id)` の索引を migration `0065` で先に足す。

PR は 3 つに分ける（憲法 I・V、公開 source の specs/011 と同じ形）。

- **PR-A**: migration `0065`（索引だけ）と、その試験。今の Worker と互換（足すだけ）。
- **PR-B**: 掃除の規則と試験。`staging` と `local` だけで動き、`production` では動かない（コードの切り替え。環境変数にしない）。
- **PR-C**: staging の日次の掃除で、消えた件数と残った件数を確かめた後、切り替えに `production` を足す。

## Technical Context

**Language/Version**: TypeScript（Cloudflare Workers）、Node 24（試験と build）

**Primary Dependencies**: Hono、D1（SQLite）。新しい依存は足さない。

**Storage**: D1。`notification_jobs`（状態、`updated_at`）、`notification_logs`（`notification_job_id` → `notification_jobs.id` `ON DELETE CASCADE`）、`audit_logs`（確認の記録）。

**Testing**: vitest。`test/retention-sweep.test.ts` は `createMigratedSqliteD1`（全 migration を当て、外部キーを有効にした SQLite）を使う。索引の試験は `node:sqlite` で migration を順に当て、`EXPLAIN QUERY PLAN` を見る（`test/hot-path-indexes.test.ts` と同じ形）。

**Target Platform**: Cloudflare Workers の Cron（日次の保持の掃除）

**Project Type**: web-service（Worker）と管理画面。今回は Worker だけ。

**Performance Goals**: 日次の掃除の時間の上限（既存の 300 秒）の中で終わる。連鎖の削除で、ジョブ 1 件ごとに試行の記録を索引で引く。

**Constraints**: 1 回の上限は既存の `DELETE_BATCH_LIMIT`（500 件、通知ジョブの数で数える）。日時は `datetime()` で比べる（データベースの既定の形とアプリの ISO の形が混ざるため）。`datetime()` が NULL になる値と、日付で始まらない値（`datetime()` は `12:00:00` を 2000-01-01、数だけの値をユリウス日として読む）は消さない。

**Scale/Scope**: 規則 1 つ、切り替え 1 つ、索引 1 つ。初回は、削除の条件を満たすジョブ（FR-003 で残すものと、日時の読めないものを除く）がたまっているので、1 日に 500 件ずつ消す。消えきる日数は、その数 ÷ 500（切り上げ）日で、対象と残す状態が変わらない場合の見込み。

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| 原則 | 確かめたこと | 結果 |
|---|---|---|
| I. 本番を壊さない | 既存の掃除の仕組み（`cappedDelete`、上限、日次の印、規則の順）に規則を 1 つ足すだけ。新しい削除の経路は、PR-B で `staging` と `local` だけで動かし、PR-C で本番を開く。PR-C は、staging の確認の後に出す。本番で開く前に、本番の対象の件数を読み取りで数え、その件数（個人の値を含まない集計）を非公開側でオーナーに示して承認を得る（保持期間の決定 2026-12-10 とは別に、数えた初回の範囲の承認）。 | 合格 |
| II. 計画してから作る | spec → plan → tasks の順。曖昧な点は spec の Clarifications に記録した（オーナーの決定 2 つと、自己点検の 2 つ）。 | 合格 |
| III. 公開と非公開を分ける | 規則・試験・migration は公開 source。運用の保持の方針、監視の説明、本番の件数は非公開側だけに書く。 | 合格 |
| IV. データを守る | 本番の削除は、オーナーが決めた保持期間に従う。対象は、非公開側で本番の件数を集計（読み取りだけ）して確かめ、その件数でオーナーの承認を得てから PR-C を昇格する。消した件数は既存の掃除と同じ構造化された記録（`retention_sweep` のログ）に出て、掃除の日次の印は完了したことだけを示す（件数は印には残らない）。この 2 つを削除の監査の記録とする（既存の保持の掃除と同じ）。確認の記録は消さない。試験と記録に個人情報を出さない。 | 合格 |
| V. migration の互換 | `0065` は `CREATE INDEX IF NOT EXISTS` だけで、今の Worker の読み書きを変えない。規則より前の別の PR（PR-A）で入れる。番号は main の最新（`0064`）の次。公開 #38（draft、spec 014）は `0062_minimo_four_store_sync.sql` を足すが、main の `0062` は既に `0062_reservation_menu_change_operations.sql` が使っている。PR-A（`0065`）を先に入れ、#38 は取り込み直すときに `0066` 以降へ番号を変える。索引の作成は、通知の試行の記録の件数に比例する 1 回の書き込みで、配備の migration の段で終わる。 | 合格 |
| VI. 試験と証拠 | 規則の試験は、規則の無い今のコードで失敗する。今の「`notification_jobs` は消さない」の試験は、新しい振る舞いに合わせて書き換え、未確認の失敗を消さない期待で強める（弱めない）。型検査・試験・build・knip を通す。 | 合格 |
| VII. 認可と安全な書き込み | 管理画面の書き込みと予約の変更には触れない。確認の操作（`admin_sync_job_acknowledged`）の意味は変えない。 | 該当なし |
| VIII. 画面の品質 | 画面は変えない。予約の詳細の通知の履歴が、90 日を超えた予約で空になることを spec の Edge Cases に書いた。 | 該当なし |

## Project Structure

### Documentation (this feature)

```text
specs/015-notification-retention/
├── plan.md              # この文書
├── research.md          # 決めたことと理由
├── data-model.md        # 対象の表、状態、消す条件、索引
├── quickstart.md        # 確かめ方
├── checklists/
│   ├── requirements.md  # spec の品質の点検
│   └── data-deletion.md # 削除と migration の点検（/speckit-checklist）
└── tasks.md             # /speckit-tasks で作る
```

外部に公開する API・画面・形式は変えないので、`contracts/` は作らない（掃除の規則は Worker の内部）。

### Source Code (repository root)

```text
migrations/
└── 0065_notification_logs_job_index.sql    # PR-A: 索引を足すだけ

src/
├── retention-sweep.ts      # PR-B: 規則を最後に足す、冒頭と規則の説明のコメントを直す
├── runtime-config.ts       # PR-B: isNotificationRetentionSweepEnabled（staging・local）。PR-C で production を足す
└── index.ts                # PR-B: 日次の掃除に切り替えの値を渡す

test/
├── notification-logs-job-index.test.ts   # PR-A: migration を順に当て、索引ができ、引くときに使われる
└── retention-sweep.test.ts               # PR-B: 「消さない」の試験を書き換え、新しい試験と、切り替えの環境ごとの値の試験を足す。PR-C で本番の期待を変える
```

**Structure Decision**: 既存の 1 つの Worker の構成のまま。新しいファイルは migration と索引の試験だけ。

## PR の分け方と順

1. PR-A（migration）: `0065` と索引の試験。マージの後、非公開側で採用する（`0065` は migration の守りの番号の上限を 1 つ上げる）。
2. PR-B（規則、本番では動かない）: PR-A の後。非公開側では、PR-A と同じ採用に入れてもよい（配備は migration を Worker より先に当てる）。
3. staging の確認: 次の日次の掃除の後に、staging の通知ジョブの件数（状態ごと、90 日を超えたもの）を読み取りで数え、規則のとおりに消え、未確認の失敗と進行中が残ったことを確かめる。
4. PR-C（本番を開く）: 切り替えに `production` を足す。非公開側で採用する前に、本番の対象の件数を読み取りで数え、その件数（集計だけ）を非公開の PR か issue でオーナーに示し、承認を得る。承認の後に採用し、本番へ昇格する。

## Complexity Tracking

違反は無い。
