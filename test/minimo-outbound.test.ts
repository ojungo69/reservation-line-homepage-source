import { describe, expect, it, onTestFinished } from "vitest";
import { availabilityKey, carryOwnership, checkSchedule, loadAvailabilityInputs, planOutboundDay, scheduleKey } from "../src/minimo/outbound";
import { seedLockOwnerReservation } from "./helpers/lock-owner";
import type { MinimoSchedule } from "../src/minimo/schedule";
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
  const previousOwned = { "artist-1": [at("04:00")] };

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
    const plan = planOutboundDay(halfHour, { date, entries: [entry] }, day, {}, now, new Set(["new", "second"]));
    expect(plan.schedule.entries[0].openSlots).toEqual([at("09:30"), at("11:30")]);
    expect(plan.owned).toEqual({ "artist-1": [at("10:00"), at("10:30"), at("11:00")] });
  });

  it("limits closures to the selected booking and retains ownership until the regular sweep", () => {
    const unrelated = { ...target, reservationId: "other", startAt: at("03:15"), endAt: at("03:30") };
    const memo = { ...unrelated, reservationId: undefined };
    const day = { hours: [], intervals: [target, unrelated, memo, { ...memo, resourceId: null }] };
    const plan = planOutboundDay(account, schedule, day, previousOwned, now, ids);
    expect(plan).toMatchObject({
      closed: 1, reopened: 0, owned: { "artist-1": [at("01:00"), at("04:00")] },
      schedule: { entries: [{ openSlots: [at("03:00")] }, { openSlots: [at("01:00")] }] }
    });
    expect(planOutboundDay(account, plan.schedule, day, plan.owned, now, ids))
      .toMatchObject({ changed: false, reopened: 0, owned: plan.owned });
    expect(planOutboundDay(account, plan.schedule, { ...inputs, intervals: [] }, plan.owned, now))
      .toMatchObject({ reopened: 2, owned: {} });
  });

  it("preserves unrelated and elapsed starts, even on a closed day or with stale delivery", () => {
    const staff = [...account.staff, { ...account.staff[0], rimaUserId: "unmapped", resourceId: "other" }];
    const day = { intervals: [target], hours: [] };
    expect(planOutboundDay({ ...account, staff }, schedule, day, {}, now, ids).schedule.entries[1])
      .toEqual(schedule.entries[1]);
    expect(planOutboundDay(account, schedule, day, previousOwned, Date.parse(at("01:00")), ids))
      .toMatchObject({ changed: false, schedule, owned: previousOwned });
    expect(planOutboundDay(account, schedule, day, previousOwned, now, new Set()))
      .toMatchObject({ changed: false, schedule, owned: previousOwned });
  });

  it("does not claim a start that was closed already", () => {
    const manual = { ...schedule, entries: [{ ...schedule.entries[0], openSlots: [at("03:00")] }] };
    expect(planOutboundDay(account, manual, { intervals: [target], hours: [] }, {}, now, ids))
      .toMatchObject({ changed: false, schedule: manual, owned: {} });
  });

  it("skips a local Minimo copy covered by the same stylist's remote booking", () => {
    const remote = { id: "remote", staffId: "artist-1", status: "confirmed" as const, startAt: target.startAt, endAt: target.endAt };
    const observed = { date, entries: [{ ...schedule.entries[0], reservations: [remote] }] };
    const day = { intervals: [{ ...target, minimoOrigin: true }], hours: [] };
    expect(planOutboundDay(account, observed, day, {}, now, ids)).toMatchObject({ changed: false, owned: {} });
  });
});

describe("Minimo availability ownership", () => {
  it("orders canonically equivalent but distinct provider ids consistently", () => {
    const entries = schedule.entries.map((entry, index) => ({ ...entry, staffId: index ? "e\u0301" : "é" }));
    const reversed = { date, entries: [...entries].reverse() };
    expect(availabilityKey({ date, entries }, now)).toBe(availabilityKey(reversed, now));
    expect(scheduleKey({ date, entries })).toBe(scheduleKey(reversed));
  });

  it("closes a 90-minute start overlapping busy time and reopens only its own closure", () => {
    const closed = planOutboundDay(account, schedule, inputs, {}, now);
    expect(closed.schedule.entries[0].openSlots).toEqual([at("03:00")]);
    expect(closed.schedule.entries[1].openSlots).toEqual([at("01:00")]);
    expect(closed.owned).toEqual({ "artist-1": [at("01:00")] });
    expect(closed.closed).toBe(1);
    const reopened = planOutboundDay(account, closed.schedule, { ...inputs, intervals: [] },
      closed.owned, now);
    expect(reopened.schedule.entries[0].openSlots).toEqual([at("01:00"), at("03:00")]);
    expect(reopened.reopened).toBe(1);
    expect(reopened.owned).toEqual({});
  });

  it("does not reopen a manually closed start or a slot occupied by a new remote booking", () => {
    const manual = { ...schedule, entries: [{ staffId: "artist-1", openSlots: [at("03:00")], reservations: [] }] };
    expect(planOutboundDay(account, manual, { ...inputs, intervals: [] }, {}, now)
      .schedule.entries[0].openSlots).toEqual([at("03:00")]);
    const closed = planOutboundDay(account, schedule, inputs, {}, now);
    const booked = { ...closed.schedule, entries: closed.schedule.entries.map((entry) => entry.staffId === "artist-1"
      ? { ...entry, reservations: [{ id: "remote-new", staffId: "artist-1", status: "confirmed" as const, startAt: at("01:30"), endAt: at("02:30") }] }
      : entry) };
    const plan = planOutboundDay(account, booked, { ...inputs, intervals: [] },
      closed.owned, now);
    expect(plan.reopened).toBe(0);
    expect(plan.schedule.entries[0].openSlots).toEqual([at("03:00")]);
  });

  it("stops the day when a mapped staff reservation has an unknown or missing status", () => {
    const withReservation = (staffId: string) => ({ ...schedule, entries: schedule.entries.map((entry) => entry.staffId === staffId
      ? { ...entry, reservations: [{ id: "remote-unknown", staffId, status: "ignored" as const, startAt: null, endAt: null }] }
      : entry) });
    expect(() => checkSchedule(account, withReservation("artist-1"))).toThrow("minimo_unknown_reservation_status");
    expect(() => checkSchedule(account, withReservation("unmapped"))).not.toThrow();
    expect(() => checkSchedule(account, { date, entries: [] })).toThrow("minimo_staff_missing");
  });

  it("keeps negotiating and treated reservations busy without stopping the day's other writes", () => {
    const closed = planOutboundDay(account, schedule, inputs, {}, now);
    const held = (startAt: string | null, endAt: string | null) => ({ ...closed.schedule, entries: closed.schedule.entries.map((entry) =>
      entry.staffId === "artist-1"
        ? { ...entry, reservations: [{ id: "remote-held", staffId: "artist-1", status: "held" as const, startAt, endAt }] }
        : entry) });
    const busyLater = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("03:30"), endAt: at("04:00") }] };
    const plan = planOutboundDay(account, held(at("01:30"), at("02:30")), busyLater, closed.owned, now);
    expect(plan.reopened).toBe(0);
    expect(plan.closed).toBe(1);
    expect(plan.schedule.entries[0].openSlots).toEqual([]);
    expect(() => checkSchedule(account, held(at("01:30"), at("02:30")))).not.toThrow();
    expect(() => checkSchedule(account, held(null, null))).toThrow("minimo_unknown_reservation_status");
    expect(() => checkSchedule(account, held(at("01:00"), at("03:00")))).toThrow("minimo_duration_exceeds_mapping");
  });

  it("treats a local Minimo-origin reservation as busy unless the staff's Minimo schedule shows a booking over it", () => {
    const labeled = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("03:00"), endAt: at("04:00"), minimoOrigin: true }] };
    expect(planOutboundDay(account, schedule, labeled, {}, now)).toMatchObject({ closed: 1,
      schedule: { entries: [{ openSlots: [at("01:00")] }, { openSlots: [at("01:00")] }] } });
    const booked = { ...schedule, entries: schedule.entries.map((entry) => entry.staffId === "artist-1"
      ? { ...entry, reservations: [{ id: "remote", staffId: "artist-1", status: "held" as const, startAt: at("03:00"), endAt: at("04:00") }] }
      : entry) };
    // Re-entered from that Minimo booking, it only keeps a closed slot closed, as an imported block does.
    expect(planOutboundDay(account, booked, labeled, {}, now).closed).toBe(0);
  });

  it("counts a Minimo-labeled reservation as Minimo's own only over the part a Minimo booking covers", () => {
    const hour = { ...account, staff: [{ ...account.staff[0], maxDurationMinutes: 60 }] };
    const day = { date, entries: [{ staffId: "artist-1", openSlots: [at("03:30"), at("05:00")],
      reservations: [{ id: "remote", staffId: "artist-1", status: "confirmed" as const, startAt: at("04:00"), endAt: at("04:30") }] }] };
    const labeled = { ...inputs, intervals: [{ resourceId: "resource-osaka", startAt: at("04:00"), endAt: at("06:00"), minimoOrigin: true }] };
    // Local 13:00-15:00 JST, Minimo's booking only 13:00-13:30: 14:00 lies where nothing on Minimo occupies the
    // stylist, so it closes. 12:30 reaches only the covered half hour and stays open, as for an imported block.
    expect(planOutboundDay(hour, day, labeled, {}, now)).toMatchObject({ closed: 1,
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
    expect(planOutboundDay(account, schedule, { intervals: [], hours: [] }, {}, now).closed).toBe(2);
    expect(planOutboundDay(account, schedule,
      { ...inputs, intervals: [{ ...inputs.intervals[0], resourceId: "different-resource" }] }, {}, now).closed).toBe(0);
    expect(planOutboundDay(account, schedule,
      { ...inputs, intervals: [{ ...inputs.intervals[0], resourceId: null }] }, {}, now).closed).toBe(1);
  });
});

describe("Minimo ownership carried over to the list just read (specs/036-minimo-accept-and-tell)", () => {
  // 09:00 in Japan on that day. The stylist has open starts at 12, 13, 17 and 19 o'clock; this system closed 15 and 18.
  const morning = Date.parse(at("00:00"));
  const dayBefore = morning - 24 * 60 * 60_000;
  const [noon, one, three, five, six, seven] = ["03:00", "04:00", "06:00", "08:00", "09:00", "10:00"].map(at);
  type Booking = MinimoSchedule["entries"][number]["reservations"][number];
  const booking = (startAt: string, endAt: string, over: Partial<Booking> = {}): Booking =>
    ({ id: "booking", staffId: "artist-1", status: "confirmed", startAt, endAt, ...over });
  const list = (openSlots: string[], reservations: Booking[] = [], others: MinimoSchedule["entries"] = []): MinimoSchedule =>
    ({ date, entries: [{ staffId: "artist-1", openSlots, reservations }, ...others] });
  const open = [noon, one, five, seven];
  const rights = { "artist-1": [three, six] };
  const carry = (observed: MinimoSchedule, nowMs: number, before = list(open), owned: Record<string, string[]> = rights) => {
    const carried = carryOwnership({ snapshot: before, owned }, observed, nowMs);
    return { owned: carried.owned, edit: carried.edit };
  };

  it.each<[string, number, string[], string[]]>([
    ["nothing", morning, open, [three, six]],
    ["the order", morning, [...open].reverse(), [three, six]],
    ["a start that has begun", Date.parse(noon), [one, five, seven], [three, six]],
    ["today's first start, taken by the cutoff", morning, [one, five, seven], [three, six]],
    // The cutoff may have reached 15:00 too, so only the right after the first open start stays.
    ["today's first two starts", morning, [five, seven], [six]],
    // At 11:30 no cutoff reaches 18:00 yet, although that is ahead of the first open start.
    ["today's starts up to 19:00", Date.parse(at("02:30")), [seven], [six]],
    ["every start of today", morning, [], []]
  ])("keeps the rights that can still be used, and names nobody, when Minimo changed %s", (_name, nowMs, now, kept) => {
    expect(carry(list(now), nowMs)).toEqual({ owned: { "artist-1": kept }, edit: null });
  });

  it.each<[string, number, string[], { closed: number; opened: number }]>([
    ["closed the first start of a later day", dayBefore, [one, five, seven], { closed: 1, opened: 0 }],
    ["closed a later day", dayBefore, [], { closed: 4, opened: 0 }],
    ["closed a start of today between two open ones", morning, [noon, five, seven], { closed: 1, opened: 0 }],
    ["closed the end of today", morning, [noon, one], { closed: 2, opened: 0 }],
    // No cutoff reaches eight hours ahead.
    ["closed today up to its last start", morning, [seven], { closed: 3, opened: 0 }],
    ["opened a start that this system had closed", morning, [...open, three], { closed: 0, opened: 1 }],
    ["moved an opening", dayBefore, [noon, one, five, six], { closed: 1, opened: 1 }]
  ])("gives the day's rights up and counts the change when a person %s", (_name, nowMs, now, edit) => {
    expect(carry(list(now), nowMs)).toEqual({ owned: {}, edit });
  });

  it("takes the cells of a booking that came, went or moved for Minimo's own doing", () => {
    const free = list(open);
    // 13:00 to 13:45 closes the 13:00 cell; a booking from 16:45 touches the 16:30 cell and the 17:00 one.
    const booked = list([noon, five, seven], [booking(one, at("04:45"))]);
    const moved = list([noon, one, seven], [booking(at("07:45"), at("08:15"))]);
    for (const [before, after] of [[free, booked], [booked, free], [booked, moved], [moved, booked],
      [booked, list(open, [booking(one, at("04:45"), { status: "cancelled", startAt: null, endAt: null })])],
      // One booking went and another came to the same cell between two readings.
      [booked, list([noon, five, seven], [booking(one, at("04:45"), { id: "next" })])]]) {
      for (const nowMs of [morning, dayBefore]) expect(carry(after, nowMs, before)).toEqual({ owned: rights, edit: null });
    }
  });

  it.each(["ignored", "held"] as const)("takes nothing for a person's that a booking read as %s without a time may have done", (status) => {
    const before = list([noon, five, seven], [booking(one, one, { status, startAt: null, endAt: null })]);
    // It went, and its start opened. Or it can be read now, and closes the one where it stands.
    expect(carry(list(open), dayBefore, before)).toEqual({ owned: rights, edit: null });
    expect(carry(list([noon, five], [booking(seven, at("10:30"))]), dayBefore, before)).toEqual({ owned: rights, edit: null });
    // It can be read now and still stands there, so only a person can have opened the start.
    expect(carry(list(open, [booking(one, at("04:45"))]), dayBefore, before).edit).toEqual({ closed: 0, opened: 1 });
  });

  it("takes no start more than six hours ahead for the cutoff's", () => {
    for (const [nowMs, edit] of [[morning, null], [morning - 1, { closed: 1, opened: 0 }]] as const) {
      expect(carry(list([seven]), nowMs, list([three, seven]), { "artist-1": [five] }).edit).toEqual(edit);
    }
  });

  it("ends the right to a start that is open again, whoever closes that one next", () => {
    // A booking over the 14:30 cell and the 15:00 one, which this system had closed, goes.
    const booked = list(open, [booking(at("05:30"), at("06:30"))]);
    for (const nowMs of [morning, dayBefore]) {
      expect(carry(list([noon, one, three, five, seven]), nowMs, booked)).toEqual({ owned: { "artist-1": [six] }, edit: null });
    }
  });

  it("takes a change that no booking made for a person's", () => {
    const booked = list([noon, five, seven], [booking(one, at("04:45"))]);
    // Opened under a booking that stays, closed beside one, and closed under a request, which closes no cell by itself.
    expect(carry(list(open, booked.entries[0].reservations), dayBefore, booked).edit).toEqual({ closed: 0, opened: 1 });
    expect(carry(list([noon, seven], booked.entries[0].reservations), dayBefore, booked).edit).toEqual({ closed: 1, opened: 0 });
    expect(carry(list([noon, five, seven], [booking(one, at("04:45"), { status: "held" })]), dayBefore).edit).toEqual({ closed: 1, opened: 0 });
  });

  it("judges each stylist alone, and only those this system closed something for", () => {
    const other = (openSlots: string[]) => [{ staffId: "artist-2", openSlots, reservations: [] }];
    const before = list(open, [], other([noon, seven]));
    const both = { ...rights, "artist-2": [five] };
    // The second one's day is over, as a cutoff of today leaves it; the first one closed a start.
    expect(carry(list([noon, five, seven], [], other([])), morning, before, both))
      .toEqual({ owned: { "artist-2": [] }, edit: { closed: 1, opened: 0 } });
    expect(carry(list(open, [], other([])), dayBefore, before)).toEqual({ owned: rights, edit: null });
    expect(carry(list([]), dayBefore, before, { "artist-1": [] }).edit).toBeNull();
  });
});
