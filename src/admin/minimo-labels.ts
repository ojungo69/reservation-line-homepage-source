import type { AdminUser } from "./access";
import type { AdminExternalBlockListItem } from "./operations";
import { adminWriteSnapshot } from "./write-authorization";
import { displayMinimoLabel, type MinimoLabel } from "../minimo/calendar-label";
import { parseMinimoConfig, type MinimoAccount } from "../minimo/config";
import { providerFor } from "../minimo/connector";
import { minimoConnectionHash } from "../minimo/state";

export type LabelEnvironment = Parameters<typeof parseMinimoConfig>[0];
type Target = {
  id: string; booking: string; staff: string; config: string;
  store: string; resource: string; startAt: string; endAt: string;
};

// Only already authorized rows can be candidates. Query the same scope again after
// the device replies so a reassignment, cancellation or revoked login fails closed.
async function currentTargets(db: D1Database, admin: AdminUser, blocks: AdminExternalBlockListItem[]) {
  const actor = adminWriteSnapshot(admin);
  const store = admin.role === "staff" ? admin.store_id : null;
  const rows = await db.prepare(`SELECT b.id, b.store_id AS store, b.resource_id AS resource,
      b.minimo_reservation_id AS booking, b.minimo_staff_id AS staff, sync.config_hash AS config,
      b.start_at AS startAt, b.end_at AS endAt
    FROM external_blocks b JOIN minimo_sync_state sync ON sync.store_id=b.store_id
    WHERE b.id IN (SELECT value FROM json_each(?)) AND b.source='minimo' AND b.status='active'
      AND b.minimo_reservation_id IS NOT NULL AND b.minimo_staff_id IS NOT NULL
      AND (? IS NULL OR b.store_id=?) AND sync.sweep_mode='apply' AND ${actor.sql}
      AND NOT EXISTS (SELECT 1 FROM minimo_sync_state WHERE paused_reason IS NOT NULL OR rate_limited_until>?)`)
    .bind(JSON.stringify(blocks.map(b => b.id)), store, store, ...actor.bindings, new Date().toISOString())
    .all<Target>();
  const current = new Map(rows.results.map(row => [row.id, row]));
  return blocks.flatMap(block => {
    const row = current.get(block.id);
    return row && row.store === block.storeId && row.resource === block.resourceId
      && row.startAt === block.startAt && row.endAt === block.endAt ? [row] : [];
  });
}

type Matched = { target: Target; label: Partial<MinimoLabel> };

// The device reads a volatile index, never the salon service. Serialize requests
// to the same device account and bound the total time spent on optional labels.
async function readStore(account: MinimoAccount, env: LabelEnvironment, targets: Target[], signal: AbortSignal) {
  const matches: Matched[] = [];
  if (!account.connectorKey || !targets.some(row => row.store === account.storeId)) return matches;
  const config = await minimoConnectionHash(account);
  const provider = providerFor({ account, signal }, env.MINIMO_CONNECTOR, "apply");
  for (const target of targets) {
    if (signal.aborted) break;
    if (target.store !== account.storeId || target.config !== config) continue;
    if (!account.staff.some(s => s.resourceId === target.resource && s.rimaUserId === target.staff)) continue;
    try {
      const label = displayMinimoLabel(await provider.calendarLabel?.({
        id: target.booking, staffId: target.staff, startAt: target.startAt, endAt: target.endAt
      }));
      if (label && !signal.aborted) matches.push({ target, label });
    } catch {
      break;
    }
  }
  return matches;
}

export async function addMinimoLabels(
  db: D1Database, admin: AdminUser, env: LabelEnvironment, blocks: AdminExternalBlockListItem[]
) {
  if (env.MINIMO_SYNC_MODE !== "apply" || !env.MINIMO_CONNECTOR || (admin.role === "staff" && !admin.store_id)) return;
  const candidates = blocks.filter(b => b.source === "minimo" && b.status === "active").slice(0, 12);
  if (!candidates.length) return;
  try {
    const { accounts } = parseMinimoConfig(env);
    const targets = await currentTargets(db, admin, candidates);
    if (!targets.length) return;
    const signal = AbortSignal.timeout(1500);
    const labels = (await Promise.all(accounts.map(account => readStore(account, env, targets, signal)))).flat();
    if (!labels.length) return;
    const fresh = await currentTargets(db, admin, candidates);
    for (const { target, label } of labels) {
      const row = fresh.find(r => r.id === target.id);
      if (row?.booking !== target.booking || row.staff !== target.staff || row.config !== target.config) continue;
      const block = candidates.find(b => b.id === target.id);
      if (block) block.minimoLabel = label;
    }
  } catch {
    // No payloads or transport errors in logs. An unavailable label must not hide the calendar.
  }
}
