import { sanitizeCustomerNameForCalendarSummary } from "../pii-normalize";
import type { MinimoReservation, MinimoSchedule } from "./schedule";

export type CalendarTarget = { id: string; staffId: string; startAt: string; endAt: string };
export type MinimoLabel = { menu: string; name: string };

const field = (value: unknown, key: string): unknown =>
  value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;

function clean(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const safe = sanitizeCustomerNameForCalendarSummary(value);
  const probe = safe.normalize("NFKC");
  if (safe === "ご予約" || safe === "氏名未登録" || /https?:\/\/|www\./i.test(probe)) return "";
  if (/\d{8}/.test(probe.replace(/[\p{P}\p{Z}\p{Cf}]/gu, ""))) return "";
  return Array.from(safe.replaceAll("｜", " ").replace(/\s+/g, " ").trim()).slice(0, limit).join("");
}

function project(raw: unknown): MinimoLabel {
  const customer = field(field(raw, "customer_profile"), "new_entity");
  const family = clean(field(customer, "last_name"), 35);
  const given = clean(field(customer, "first_name"), 35);
  const menu = clean(field(field(raw, "new_menu_entity"), "menu_name") ?? field(raw, "menu_name"), 110);
  return { menu, name: family && given ? clean(family + " " + given, 71) : "" };
}

export function displayMinimoLabel(label?: MinimoLabel | null): Partial<MinimoLabel> | undefined {
  const menu = clean(label?.menu, 110);
  const name = clean(label?.name, 71);
  if (!menu && !name) return undefined;
  return { ...(menu && { menu }), ...(name && { name }) };
}

export function privateMinimoTitle(label?: MinimoLabel | null): string {
  const safe = displayMinimoLabel(label);
  const title = ["ミニモ予約（自動連携）", safe?.menu, safe?.name].filter(Boolean).join("｜");
  return Array.from(title).slice(0, 240).join("");
}

type Remembered = MinimoLabel & { date: string; row: MinimoReservation; expires: number };

// One bounded, volatile index per opted-in salon. Never attach display fields to a schedule or a D1 row.
export class CalendarLabels {
  private readonly byId = new Map<string, Remembered>();

  constructor(private readonly now: () => number, private readonly staff: ReadonlySet<string>) {}

  clear() {
    this.byId.clear();
  }

  private capture(date: string, row: MinimoReservation, raw: unknown, expires: number) {
    this.byId.delete(row.id);
    if (!this.staff.has(row.staffId) || row.status !== "confirmed" || String(field(raw, "reservation_id")) !== row.id) return;
    if (this.byId.size >= 2000) this.byId.delete(this.byId.keys().next().value!);
    this.byId.set(row.id, { ...project(raw), date, row, expires });
  }

  remember(day: MinimoSchedule, raw: unknown) {
    const time = this.now();
    for (const [id, prior] of this.byId) {
      if (prior.date === day.date || prior.expires <= time) this.byId.delete(id);
    }
    const entries = field(raw, "entries");
    if (!Array.isArray(entries)) return;
    for (const [i, entry] of day.entries.entries()) {
      const rows = field(entries[i], "reservation");
      if (!Array.isArray(rows)) continue;
      for (const [j, row] of entry.reservations.entries()) {
        this.capture(day.date, row, rows[j], time + 3_600_000);
      }
    }
  }

  lookup(target: CalendarTarget): MinimoLabel | null {
    const entry = this.byId.get(target.id);
    if (!entry || entry.expires <= this.now()) return null;
    const { row, menu, name } = entry;
    return row.staffId === target.staffId && row.startAt === target.startAt && row.endAt === target.endAt
      ? { menu, name } : null;
  }
}
