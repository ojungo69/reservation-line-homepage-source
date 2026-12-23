import type { SqliteD1Database } from "./sqlite-d1";

const MINUTE = 60_000;
export const jst = (day: string, clock: string) => new Date(`${day}T${clock}:00+09:00`).toISOString();

/** One shop in Kyoto, closed on Wednesdays, with two customers and four menus. */
export const createShop = (db: SqliteD1Database) => {
  let serial = 0;
  db.sqlite.exec(`
    DELETE FROM store_business_hours; DELETE FROM services WHERE id NOT IN (SELECT service_id FROM reservations);
    INSERT INTO services (id, store_id, name, duration_minutes) VALUES
      ('menu-60', 'kyoto', 'Body', 60), ('menu-15', 'kyoto', 'Head', 15), ('service_kyoto_hair_removal_full_60', 'kyoto', 'Full', 55), ('service_kyoto_facial_photo_30', 'kyoto', 'Photo', 5);
    INSERT INTO customers (id, display_name, phone_normalized, memo, allergy_notes) VALUES ('hana', 'Hana', '09000001234', 'a memo', 'an allergy'), ('mao', 'Mao', NULL, NULL, NULL);
  `);
  for (let weekday = 0; weekday < 7; weekday++) {
    if (weekday === 3) continue;
    db.sqlite.prepare("INSERT INTO store_business_hours (id, store_id, weekday, opens_at, closes_at, active) VALUES (?, 'kyoto', ?, '10:00', '13:00', 1), (?, 'kyoto', ?, '14:00', '19:00', 1)").run(`a${weekday}`, weekday, `b${weekday}`, weekday);
  }

  const book = (values: { status?: string; start: string; minutes: number; id?: string; customer?: string; checkedIn?: string; expires?: string; menus?: string[]; locks?: boolean; line?: string }) => {
    const id = values.id ?? `r${serial++}`, startMs = Date.parse(values.start), total = values.minutes + 5, end = new Date(startMs + total * MINUTE).toISOString();
    db.sqlite.prepare(`
      INSERT INTO reservations (id, idempotency_key, store_id, service_id, customer_id, resource_id, source, status, start_at, end_at, duration_minutes, checked_in_at, pending_expires_at, line_identity_id, created_at)
      VALUES (?, ?, 'kyoto', ?, ?, 'resource_kyoto_calendar', 'phone_admin', ?, ?, ?, ?, ?, ?, ?, '2027-01-06 01:02:03')
    `).run(id, id, values.menus?.[0] ?? "menu-60", values.customer ?? "hana", values.status ?? "confirmed", values.start, end, total, values.checkedIn ?? null, values.expires ?? null, values.line ?? null);
    (values.menus ?? []).forEach((menu, order) => db.sqlite.prepare(
      "INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes) VALUES (?, ?, ?, ?, 10)"
    ).run(id, menu, order, `${menu} then`));
    if (values.locks !== false) {
      for (let at = startMs; at < startMs + total * MINUTE; at += 5 * MINUTE) {
        const slot = new Date(at).toISOString();
        db.sqlite.prepare("INSERT INTO slot_locks (id, store_id, resource_id, slot_at, owner_type, owner_id, lock_status) VALUES (?, 'kyoto', 'resource_kyoto_calendar', ?, 'reservation', ?, 'confirmed')").run(`l${serial++}`, slot, id);
        db.sqlite.prepare("INSERT INTO customer_time_locks (id, customer_id, slot_at, owner_type, owner_id, lock_status) VALUES (?, ?, ?, 'reservation', ?, 'confirmed')").run(`t${serial++}`, values.customer ?? "hana", slot, id);
      }
    }
    return id;
  };

  const block = (source: string, start: string, end: string, title: string | null = null) => db.sqlite.prepare(`
    INSERT INTO external_blocks (id, store_id, resource_id, source, title_snapshot, start_at, end_at, status, minimo_reservation_id, minimo_staff_id, google_event_id)
    VALUES (?, 'kyoto', 'resource_kyoto_calendar', ?, ?, ?, ?, 'active', ?, ?, ?)
  `).run(
    `x${serial++}`, source, title, start, end, source === "minimo" ? `m${serial}` : null, source === "minimo" ? "staff" : null, source === "google_calendar" ? `g${serial}` : null
  );

  const close = (start: string, end: string, reason: string | null) => db.sqlite.prepare(
    "INSERT INTO store_closures (id, store_id, starts_at, ends_at, reason, source) VALUES (?, 'kyoto', ?, ?, ?, 'admin')"
  ).run(`c${serial++}`, start, end, reason);

  /** A LINE account of a customer, as the official account last saw it. */
  const line = (id: string, customer: string, friend = "friend") => db.sqlite.prepare(`
    INSERT INTO line_identities (id, customer_id, provider, channel_id, line_user_id, official_friend_status) VALUES (?, ?, 'line', 'channel', ?, ?)
  `).run(id, customer, `U-${id}`, friend);

  /** What LINE says it has counted this month. */
  const quota = (used: number, limit: number | null = 200) => db.sqlite.prepare(
    "INSERT OR REPLACE INTO line_quota_snapshots (year_month, total_usage, quota_value, fetched_at) VALUES ('2027-01', ?, ?, '2027-01-07T02:55:00.000Z')"
  ).run(used, limit);

  return { book, block, close, line, quota };
};
