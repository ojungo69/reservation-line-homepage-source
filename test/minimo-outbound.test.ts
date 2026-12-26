import { describe, expect, it, onTestFinished } from "vitest";
import { availabilityKey, loadAvailabilityInputs, planOutboundDay, reviewAvailability, scheduleKey } from "../src/minimo/outbound";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import { addMemo, createMinimoFixture } from "./helpers/minimo";

const date = "2026-09-29";
const at = (time: string) => `${date}T${time}:00.000Z`;
const account = {
  storeId: "osaka", salonId: "salon-osaka", password: "synthetic", intervalMinutes: 30,
  staff: [{ rimaUserId: "artist-1", resourceId: "resource-osaka", maxDurationMinutes: 90 }]
};
const schedule = {
  date,
  entries: [
    { staffId: "artist-1", openSlots: [at("01:00"), at("03:00")], reservations: [] },
    { staffId: "unmapped", openSlots: [at("01:00")], reservations: [] }
  ]
};
const now = Date.parse(at("00:00"));
const inputs = {
  intervals: [{ resourceId: "resource-osaka", startAt: at("02:00"), endAt: at("03:00") }],
  hours: [{ opensAt: "10:00", closesAt: "20:00" }]
};

describe("priority Minimo closures", () => {
  const ids = new Set(["new"]);
  const target = { ...inputs.intervals[0], reservationId: "new" };
  const previous = { snapshot: schedule, owned: { "artist-1": [at("04:00")] } };

  it("identifies only local reservations in the day read, excluding expired approval holds", async () => {
    const { db, accounts } = createMinimoFixture("apply");
    onTestFinished(() => db.sqlite.close());
    for (const id of ["new", "held", "expired"]) {
      seedLockOwnerReservation(db.sqlite, {
        id, customerId: "customer", startAt: at("02:00"), endAt: at("03:00"),
        status: id === "new" ? "confirmed" : "pending_approval"
      });
    }
    db.sqlite.prepare("UPDATE reservations SET pending_expires_at = ? WHERE id = 'expired'").run(at("00:00"));
    const day = await loadAvailabilityInputs(db as unknown as D1Database, accounts[0], date, now);
    expect(day.intervals.map(row => row.reservationId)).toEqual(["held", "new", undefined]);
  });

  it("closes both half-hour starts for an hour booking and a third for a second booking with five minutes of overlap", () => {
    const halfHour = { ...account, staff: [{ ...account.staff[0], maxDurationMinutes: 30 }] };
    const entry = { ...schedule.entries[0], openSlots: ["09:30", "10:00", "10:30", "11:00", "11:30"].map(at) };
    const day = { intervals: [
      { ...target, startAt: at("10:00"), endAt: at("11:00") },
      { ...target, reservationId: "second", startAt: at("11:25"), endAt: at("11:30") }
    ], hours: [] };
    const plan = planOutboundDay(halfHour, { date, entries: [entry] }, day, null, now, false, new Set(["new", "second"]));
    expect(plan.schedule.entries[0].openSlots).toEqual([at("09:30"), at("11:30")]);
    expect(plan.owned).toEqual({ "artist-1": [at("10:00"), at("10:30"), at("11:00")] });
  });

  it("limits closures to the selected booking and retains ownership until the regular sweep", () => {
    const unrelated = { ...target, reservationId: "other", startAt: at("03:15"), endAt: at("03:30") };
    const day = { hours: [], intervals: [target, unrelated, { ...unrelated, reservationId: undefined, resourceId: null }] };
    const plan = planOutboundDay(account, schedule, day, previous, now, false, ids);
    expect(plan).toMatchObject({
      closed: 1, reopened: 0, owned: { "artist-1": [at("01:00"), at("04:00")] },
      schedule: { entries: [{ openSlots: [at("03:00")] }, { openSlots: [at("01:00")] }] }
    });
    const verified = { snapshot: plan.schedule, owned: plan.owned };
    expect(planOutboundDay(account, plan.schedule, day, verified, now, false, ids))
      .toMatchObject({ changed: false, reopened: 0, owned: plan.owned });
    expect(planOutboundDay(account, plan.schedule, { ...inputs, intervals: [] }, verified, now))
      .toMatchObject({ reopened: 2, owned: {} });
  });

  it("preserves unrelated and elapsed starts, even on a closed day or with stale delivery", () => {
    const staff = [...account.staff, { ...account.staff[0], rimaUserId: "unmapped", resourceId: "other" }];
    const day = { intervals: [target], hours: [] };
    expect(planOutboundDay({ ...account, staff }, schedule, day, null, now, false, ids).schedule.entries[1])
      .toEqual(schedule.entries[1]);
    expect(planOutboundDay(account, schedule, day, previous, Date.parse(at("01:00")), false, ids))
      .toMatchObject({ changed: false, schedule, owned: previous.owned });
    expect(planOutboundDay(account, schedule, day, previous, now, false, new Set()))
      .toMatchObject({ changed: false, schedule, owned: previous.owned });
  });

  it("does not claim a closed start or forget a manual edit on blocked and diverging days", () => {
    const day = { intervals: [target], hours: [] };
    const manual = { ...schedule, entries: [{ ...schedule.entries[0], openSlots: [at("03:00")] }] };
    expect(planOutboundDay(account, manual, day, null, now, false, ids))
      .toMatchObject({ changed: false, schedule: manual, owned: {} });
    expect(planOutboundDay(account, schedule, day, previous, now, true, ids))
      .toMatchObject({ closed: 1, reopened: 0, diverged: false, owned: {} });
    expect(planOutboundDay(account, schedule, day, { ...previous, snapshot: manual }, now, false, ids))
      .toMatchObject({ closed: 1, reopened: 0, diverged: true, owned: {} });
  });

  it("skips a local Minimo copy covered by the same stylist's remote booking", () => {
    const remote = { id: "remote", staffId: "artist-1", status: "confirmed" as const, startAt: target.startAt, endAt: target.endAt };
    const observed = { date, entries: [{ ...schedule.entries[0], reservations: [remote] }] };
    const day = { intervals: [{ ...target, minimoOrigin: true }], hours: [] };
    expect(planOutboundDay(account, observed, day, null, now, false, ids)).toMatchObject({ changed: false, owned: {} });
  });
});

describe("Minimo availability ownership", () => {
  it("separates staff changes from mapped openings, including elapsed and owned starts", () => {
    const previous = { snapshot: schedule, owned: { "artist-1": [at("04:00")] } };
    const changed = { date, entries: [
      { ...schedule.entries[0], openSlots: [at("04:00"), at("05:00")] },
      { ...schedule.entries[1], staffId: "different", openSlots: [at("06:00")] }
    ] };
    const first = reviewAvailability(account.staff, previous, changed, Date.parse(at("01:00")));
    expect(first).toEqual({
      days: 1, matchingDays: 0, staffChangedDays: 1, emptyDays: 0,
      addedSlots: 2, removedSlots: 2, pastRemovedSlots: 1, ownedOpenSlots: 1
    });
    const reordered = { date, entries: [...schedule.entries].reverse().map(entry => ({
      ...entry, openSlots: [...entry.openSlots].reverse()
    })) };
    expect(reviewAvailability(account.staff, previous, reordered, now, first)).toEqual({
      ...first, days: 2, matchingDays: 1
    });
  });

  it("counts a day as a match when the only starts that left the list have begun", () => {
    const at1 = Date.parse(at("01:00"));
    const observed = { date, entries: schedule.entries.map(entry => ({ ...entry, openSlots: entry.openSlots.filter(slot => Date.parse(slot) > at1) })) };
    expect(observed).not.toEqual(schedule);
    expect(reviewAvailability(account.staff, { snapshot: schedule, owned: {} }, observed, at1)).toMatchObject({ days: 1, matchingDays: 1, removedSlots: 0 });
    expect(reviewAvailability(account.staff, { snapshot: schedule, owned: {} }, observed, at1 - 1)).toMatchObject({ days: 1, matchingDays: 0 });
  });

  it("counts an unmapped edit as a mismatch without counting it as a mapped slot change", () => {
    const observed = { date, entries: [schedule.entries[0], { ...schedule.entries[1], openSlots: [] }] };
    expect(reviewAvailability(account.staff, { snapshot: schedule, owned: {} }, observed, now)).toEqual({
      days: 1, matchingDays: 0, staffChangedDays: 0, emptyDays: 0,
      addedSlots: 0, removedSlots: 0, pastRemovedSlots: 0, ownedOpenSlots: 0
    });
  });

  it("compares starts per mapped artist when the same time moves between them", () => {
    const staff = [...account.staff, { ...account.staff[0], rimaUserId: "artist-2", resourceId: "other" }];
    const first = { ...schedule.entries[0], openSlots: [at("03:00")] };
    const second = { ...first, staffId: "artist-2", openSlots: [] };
    const snapshot = { date, entries: [first, second] };
    const current = { date, entries: [{ ...first, openSlots: [] }, { ...second, openSlots: first.openSlots }] };
    expect(reviewAvailability(staff, { snapshot, owned: { "artist-1": [at("04:00")] } }, current, now))
      .toMatchObject({ days: 1, matchingDays: 0, staffChangedDays: 0, addedSlots: 1, removedSlots: 1, emptyDays: 0, ownedOpenSlots: 0 });
  });

  it("orders canonically equivalent but distinct provider ids consistently", () => {
    const entries = schedule.entries.map((entry, index) => ({ ...entry, staffId: index ? "e\u0301" : "é" }));
    const reversed = { date, entries: [...entries].reverse() };
    expect(availabilityKey({ date, entries }, now)).toBe(availabilityKey(reversed, now));
    expect(scheduleKey({ date, entries })).toBe(scheduleKey(reversed));
  });

  it("closes a 90-minute start overlapping busy time and reopens only its own closure", () => {
    const closed = planOutboundDay(account, schedule, inputs, null, now);
    expect(closed.schedule.entries[0].openSlots).toEqual([at("03:00")]);
    expect(closed.schedule.entries[1].openSlots).toEqual([at("01:00")]);
    expect(closed.owned).toEqual({ "artist-1": [at("01:00")] });
    expect(closed.closed).toBe(1);
    const reopened = planOutboundDay(account, closed.schedule, { ...inputs, intervals: [] },
      { snapshot: closed.schedule, owned: closed.owned }, now);
    expect(reopened.schedule.entries[0].openSlots).toEqual([at("01:00"), at("03:00")]);
    expect(reopened.reopened).toBe(1);
    expect(reopened.owned).toEqual({});
  });

  it("does not reopen a manually closed start or a slot occupied by a new remote booking", () => {
    const manual = { ...schedule, entries: [{ staffId: "artist-1", openSlots: [at("03:00")], reservations: [] }] };
    expect(planOutboundDay(account, manual, { ...inputs, intervals: [] }, null, now)
      .schedule.entries[0].openSlots).toEqual([at("03:00")]);
    const closed = planOutboundDay(account, schedule, inputs, null, now);
    const booked = { ...closed.schedule, entries: closed.schedule.entries.map((entry) => entry.staffId === "artist-1"
      ? { ...entry, reservations: [{ id: "remote-new", staffId: "artist-1", status: "confirmed" as const, startAt: at("01:30"), endAt: at("02:30") }] }
      : entry) };
    const plan = planOutboundDay(account, booked, { ...inputs, intervals: [] },
      { snapshot: closed.schedule, owned: closed.owned }, now);
    expect(plan.reopened).toBe(0);
    expect(plan.schedule.entries[0].openSlots).toEqual([at("03:00")]);
  });

  // A remote edit used to throw and stop every later closure of the day; it now plans close-only.
  it("plans close-only after a remote availability edit and rejects missing mapped staff", () => {
    const closed = planOutboundDay(account, schedule, inputs, null, now);
    const previous = { snapshot: closed.schedule, owned: closed.owned };
    // Someone reopened the owned 01:00 by hand: it closes again only because it is locally busy.
    expect(planOutboundDay(account, schedule, inputs, previous, now)).toMatchObject({
      diverged: true, closed: 1, reopened: 0, owned: {},
      schedule: { entries: [{ openSlots: [at("03:00")] }, { openSlots: [at("01:00")] }] }
    });
    // An unmapped staff edit also diverges; the owned 01:00 stays closed although nothing local occupies it now.
    const edited = { ...closed.schedule, entries: [closed.schedule.entries[0], { staffId: "unmapped", openSlots: [], reservations: [] }] };
    expect(planOutboundDay(account, edited, { ...inputs, intervals: [] }, previous, now)).toMatchObject({
      diverged: true, changed: false, reopened: 0, schedule: { entries: [{ openSlots: [at("03:00")] }, { openSlots: [] }] }
    });
    expect(() => planOutboundDay(account, { date, entries: [] }, inputs, null, now))
      .toThrow("minimo_staff_missing");
  });

  it("keeps a blocked day close-only even when its availability matches the owned baseline", () => {
    const closed = planOutboundDay(account, schedule, inputs, null, now);
    const previous = { snapshot: closed.schedule, owned: closed.owned };
    const busyLater = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("03:30"), endAt: at("04:00") }] };
    expect(planOutboundDay(account, closed.schedule, busyLater, previous, now, true)).toMatchObject({
      diverged: false, closed: 1, reopened: 0, owned: {}, schedule: { entries: [{ openSlots: [] }, { openSlots: [at("01:00")] }] }
    });
  });

  it("stops the day when a mapped staff reservation has an unknown or missing status", () => {
    const withReservation = (staffId: string) => ({ ...schedule, entries: schedule.entries.map((entry) => entry.staffId === staffId
      ? { ...entry, reservations: [{ id: "remote-unknown", staffId, status: "ignored" as const, startAt: null, endAt: null }] }
      : entry) });
    expect(() => planOutboundDay(account, withReservation("artist-1"), { ...inputs, intervals: [] }, null, now))
      .toThrow("minimo_unknown_reservation_status");
    expect(planOutboundDay(account, withReservation("unmapped"), { ...inputs, intervals: [] }, null, now).changed).toBe(false);
  });

  it("keeps negotiating and treated reservations busy without stopping the day's other writes", () => {
    const closed = planOutboundDay(account, schedule, inputs, null, now);
    const previous = { snapshot: closed.schedule, owned: closed.owned };
    const held = (startAt: string | null, endAt: string | null) => ({ ...closed.schedule, entries: closed.schedule.entries.map((entry) =>
      entry.staffId === "artist-1"
        ? { ...entry, reservations: [{ id: "remote-held", staffId: "artist-1", status: "held" as const, startAt, endAt }] }
        : entry) });
    const busyLater = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("03:30"), endAt: at("04:00") }] };
    const plan = planOutboundDay(account, held(at("01:30"), at("02:30")), busyLater, previous, now);
    expect(plan.reopened).toBe(0);
    expect(plan.closed).toBe(1);
    expect(plan.schedule.entries[0].openSlots).toEqual([]);
    expect(() => planOutboundDay(account, held(null, null), busyLater, previous, now))
      .toThrow("minimo_unknown_reservation_status");
    expect(() => planOutboundDay(account, held(at("01:00"), at("03:00")), busyLater, previous, now))
      .toThrow("minimo_duration_exceeds_mapping");
  });

  it("treats a local Minimo-origin reservation as busy unless the staff's Minimo schedule shows a booking over it", () => {
    const labeled = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("03:00"), endAt: at("04:00"), minimoOrigin: true }] };
    expect(planOutboundDay(account, schedule, labeled, null, now)).toMatchObject({ closed: 1,
      schedule: { entries: [{ openSlots: [at("01:00")] }, { openSlots: [at("01:00")] }] } });
    const booked = { ...schedule, entries: schedule.entries.map((entry) => entry.staffId === "artist-1"
      ? { ...entry, reservations: [{ id: "remote", staffId: "artist-1", status: "held" as const, startAt: at("03:00"), endAt: at("04:00") }] }
      : entry) };
    // Re-entered from that Minimo booking, it only keeps a closed slot closed, as an imported block does.
    expect(planOutboundDay(account, booked, labeled, null, now).closed).toBe(0);
  });

  it("counts a Minimo-labeled reservation as Minimo's own only over the part a Minimo booking covers", () => {
    const hour = { ...account, staff: [{ ...account.staff[0], maxDurationMinutes: 60 }] };
    const day = { date, entries: [{ staffId: "artist-1", openSlots: [at("03:30"), at("05:00")],
      reservations: [{ id: "remote", staffId: "artist-1", status: "confirmed" as const, startAt: at("04:00"), endAt: at("04:30") }] }] };
    const labeled = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("04:00"), endAt: at("06:00"), minimoOrigin: true }] };
    // Local 13:00-15:00 JST, Minimo's booking only 13:00-13:30: 14:00 lies where nothing on Minimo occupies the
    // stylist, so it closes. 12:30 reaches only the covered half hour and stays open, as for an imported block.
    expect(planOutboundDay(hour, day, labeled, null, now)).toMatchObject({ closed: 1,
      schedule: { entries: [{ openSlots: [at("03:30")] }] } });
  });

  it("reads a memo as busy time on the resource its import would use, and nothing that names it", async () => {
    const { db, accounts } = createMinimoFixture("apply");
    const [{ resourceId }] = accounts[0].staff;
    // The import uses the store's first active calendar, whoever else works there.
    db.sqlite.prepare("INSERT INTO store_resources (id, store_id, resource_type, name, active) VALUES ('zz-second', 'kyoto', 'staff_calendar', '2', 1)").run();
    addMemo(db.sqlite, "memo", "kyoto", at("01:00"), at("02:00"), "相談 山田様");
    addMemo(db.sqlite, "copy", "kyoto", at("03:00"), at("04:00"), "Minimo 山田様");
    addMemo(db.sqlite, "untitled", "kyoto", at("07:00"), at("08:00"), null);
    const read = async () => (await loadAvailabilityInputs(db as unknown as D1Database, accounts[0], date, now)).intervals;
    const memo = { resourceId, reopenOnly: false, minimoOrigin: false };
    const before = await read();
    expect(before).toEqual(expect.arrayContaining([
      { ...memo, startAt: at("01:00"), endAt: at("02:00") },
      { ...memo, startAt: at("03:00"), endAt: at("04:00"), minimoOrigin: true },
      { ...memo, startAt: at("07:00"), endAt: at("08:00") }
    ]));
    // A new title alone must not look like a change between two reads of the day.
    db.sqlite.exec("UPDATE google_calendar_conflicts SET google_safe_snapshot_json = json_set(google_safe_snapshot_json, '$.summary', '休憩') WHERE id = 'overlap-memo'");
    expect(JSON.stringify(await read())).toBe(JSON.stringify(before));
    db.sqlite.close();
  });

  it("honors closed days and ignores another resource's busy interval", () => {
    expect(planOutboundDay(account, schedule, { intervals: [], hours: [] }, null, now).closed).toBe(2);
    expect(planOutboundDay(account, schedule,
      { ...inputs, intervals: [{ ...inputs.intervals[0], resourceId: "different-resource" }] }, null, now).closed).toBe(0);
    expect(planOutboundDay(account, schedule,
      { ...inputs, intervals: [{ ...inputs.intervals[0], resourceId: null }] }, null, now).closed).toBe(1);
  });
});
