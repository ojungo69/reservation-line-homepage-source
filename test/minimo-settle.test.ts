import { describe, expect, it, onTestFinished } from "vitest";
import { settledDayState } from "../src/minimo/settle";
import { runMinimoSync } from "../src/minimo/sync";
import { createMinimoFixture } from "./helpers/minimo";

const day = "2026-09-29";
const remoteKey = `salon-kyoto:${day}`;
const jst = (...times: string[]) => times.map(time => `${day} ${time}:00`);
const owned = (...times: string[]) => JSON.stringify({ "artist-kyoto": times.map(time => `${day}T${time}:00.000Z`) });
const settled = (status: string) => ({ actor_type: "system", actor_id: "minimo_sync", target_type: "store", target_id: "kyoto",
  metadata_json: JSON.stringify({ date: day, status }) });

/** Kyoto after a sweep that closed and owns 13:00 JST and left 16:00 and 18:00 open; the next sweep is due. */
async function sweptDay() {
  const f = createMinimoFixture("apply");
  const { sqlite } = f.db;
  onTestFinished(() => sqlite.close());
  f.env.MINIMO_ACCOUNTS_JSON = JSON.stringify([f.accounts[0]]);
  f.remote.set(remoteKey, jst("13:00", "16:00", "18:00"));

  const sweep = async (changes: Partial<Parameters<typeof runMinimoSync>[0]> = {}) => {
    const result = await runMinimoSync({ ...f, db: f.db as unknown as D1Database, ...changes });
    f.advance(31 * 60_000);
    return result.stores[0];
  };
  /** An hour of local occupancy from this UTC time. */
  const occupy = (time: string) => sqlite.prepare(`INSERT INTO external_blocks
    (id, store_id, resource_id, source, start_at, end_at, status) VALUES (?, 'kyoto', ?, 'admin_block', ?, ?, 'active')`)
    .run(`busy-${time}`, f.accounts[0].staff[0].resourceId, `${day}T${time}:00.000Z`,
      new Date(Date.parse(`${day}T${time}:00.000Z`) + 3_600_000).toISOString());
  const free = (id: string) => sqlite.prepare("UPDATE external_blocks SET status = 'cancelled' WHERE id = ?").run(id);
  const row = () => sqlite.prepare("SELECT * FROM minimo_schedule_state WHERE date = ?").get(day) as Record<string, string | null>;
  const baseline = () => { const { status, snapshot_json, owned_json } = row(); return { status, snapshot_json, owned_json }; };
  const settles = () => sqlite.prepare(`SELECT actor_type, actor_id, target_type, target_id, metadata_json FROM audit_logs
    WHERE action = 'minimo_sync_settle' ORDER BY rowid`).all();
  const accepts = () => sqlite.prepare("SELECT metadata_json FROM audit_logs WHERE action = 'minimo_sync_accept' ORDER BY rowid").all()
    .map(row => JSON.parse(String(row.metadata_json)) as unknown);
  const posts = () => f.requests.filter(request => request.method === "POST" && request.path.endsWith("/schedule")).length;

  /**
   * Runs `during` while the read-back of the next schedule POST is under way. It may add to the bookings, and what it
   * returns is added to the open starts.
   */
  const onReadBack = (during: (bookings: unknown[]) => string[]): typeof fetch => {
    let posted = false;
    return async (input, init) => {
      const response = await f.fetchImpl(input, init);
      if (!new URL(String(input)).pathname.endsWith("/schedule")) return response;
      const readBack = posted && init?.method === "GET";
      posted = init?.method === "POST";
      if (!readBack) return response;
      const body = await response.json() as { entries: { schedule: string[]; reservation: unknown[] }[] };
      body.entries[0].schedule.push(...during(body.entries[0].reservation));
      return Response.json(body);
    };
  };
  /** Occupies `time`, whose closing POST ends uncertain: the read-back shows a start that nobody planned. */
  const uncertainWrite = async (landed: boolean, time = "07:00", unplanned = "11:00") => {
    occupy(time);
    if (!landed) f.answerPosts("200-not-applied");
    expect(await sweep({ fetchImpl: onReadBack(() => jst(unplanned)) })).toMatchObject({ error: "minimo_write_unverified" });
    f.answerPosts("204");
    expect(row().status).toBe("pending");
  };
  /** The database, with one change made right after a run has read the day's row. */
  const changedAfterRead = (change: string) => ({ batch: f.db.batch.bind(f.db), prepare: (sql: string) => {
    const statement = f.db.prepare(sql);
    return sql.includes("FROM minimo_schedule_state WHERE store_id = ? AND date = ?")
      ? { bind: (...values: unknown[]) => ({ first: async () => {
        const found = await statement.bind(...values).first();
        sqlite.exec(change);
        return found;
      } }) }
      : statement;
  } }) as unknown as D1Database;

  await sweep();
  expect(baseline()).toMatchObject({ status: "verified", owned_json: owned("04:00") });
  return { ...f, sqlite, sweep, occupy, free, row, baseline, settles, accepts, posts, onReadBack, uncertainWrite, changedAfterRead };
}

const outcomes: [string, boolean][] = [["landed", true], ["never landed", false]];

describe("Minimo uncertain write", () => {
  it.each(outcomes)("verifies a day whose write %s and closes a later booking in the same sweep", async (_, landed) => {
    const f = await sweptDay();
    await f.uncertainWrite(landed);
    const posts = f.posts();
    f.occupy("09:00");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: landed ? 1 : 2, reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual([]);
    // One new POST from the schedule just read; the uncertain one is not sent again.
    expect(f.posts()).toBe(posts + 1);
    expect(f.settles()).toEqual([settled("verified")]);
    // Minimo cannot show who closed 16:00 in a write that landed, so that start is not ours to reopen.
    expect(f.baseline()).toMatchObject({ status: "verified",
      owned_json: landed ? owned("04:00", "09:00") : owned("04:00", "07:00", "09:00") });
    f.sqlite.exec("UPDATE external_blocks SET status = 'cancelled' WHERE source = 'admin_block'");
    await f.sweep();
    expect(f.remote.get(remoteKey)).toEqual(landed ? jst("13:00", "18:00") : jst("13:00", "16:00", "18:00"));
  });

  it.each(outcomes)("takes a day that someone changed after a write that %s as it is, without the rights from before", async (_, landed) => {
    const f = await sweptDay();
    await f.uncertainWrite(landed);
    // A stylist opens 11:30, the block behind the owned 13:00 goes and a booking takes 18:00.
    f.remote.set(remoteKey, landed ? jst("11:30", "18:00") : jst("11:30", "16:00", "18:00"));
    f.free("local-kyoto");
    f.occupy("09:00");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: landed ? 1 : 2, reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("11:30"));
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: landed ? owned("09:00") : owned("07:00", "09:00") });
    // Only the stylist's own change is counted, whether or not our write arrived.
    expect(f.accepts()).toEqual([{ date: day, closed: 0, opened: 1 }]);
    expect(f.settles()).toEqual([]);
  });

  it.each(outcomes)("goes on with a day that an older version held, without its rights, through a write that %s", async (_, landed) => {
    const f = await sweptDay();
    f.sqlite.exec("UPDATE minimo_schedule_state SET status = 'blocked'");
    // It went on closing busy starts there without moving its baseline, so nobody can tell who closed 18:00.
    f.remote.set(remoteKey, jst("16:00"));
    await f.uncertainWrite(landed);
    expect(f.remote.get(remoteKey)).toEqual(landed ? [] : jst("16:00"));
    f.free("local-kyoto");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: landed ? 0 : 1, reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: landed ? "{}" : owned("07:00") });
    expect(f.accepts()).toEqual([{ date: day, closed: 0, opened: 0 }]);
  });

  it("takes no start for a person's that a booking with an unknown status may have held", async () => {
    const f = await sweptDay();
    f.occupy("07:00");
    const fetchImpl = f.onReadBack((bookings) => {
      bookings.push({ reservation_id: "strange", status: 99 });
      return [];
    });
    expect(await f.sweep({ fetchImpl })).toMatchObject({ outcome: "complete", closed: 1 });
    // The booking goes before anybody could read it, and Minimo opens 16:00 again.
    f.remote.set(remoteKey, jst("16:00", "18:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: 1, error: undefined });
    expect(f.accepts()).toEqual([]);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("04:00", "07:00") });
  });

  it("remembers a booking that came to a start while that was being closed, so that nobody else opened it when it goes", async () => {
    const f = await sweptDay();
    f.occupy("07:00");
    const raced = { reservation_id: "raced", status: 1, visit_datetime: `${day} 16:00:00`, new_menu_entity: { time_required: 60 } };
    const fetchImpl = f.onReadBack((bookings) => {
      bookings.push(raced);
      return [];
    });
    expect(await f.sweep({ fetchImpl })).toMatchObject({ outcome: "complete", closed: 1 });
    // The store cancels it, and Minimo opens 16:00 again.
    f.remote.set(remoteKey, jst("16:00", "18:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: 1, error: undefined });
    expect(f.accepts()).toEqual([]);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("04:00", "07:00") });
  });

  it("does not bring the rights from before a person's change back when it withdraws a write", async () => {
    const f = await sweptDay();
    // A stylist closes 18:00. The booking that takes 16:00 is moved away while the marker of its closing is saved.
    f.remote.set(remoteKey, jst("16:00"));
    f.occupy("07:00");
    const db = { prepare: f.db.prepare.bind(f.db), batch: async (statements: D1PreparedStatement[]) => {
      const result = await f.db.batch(statements);
      if (f.row().status === "pending") f.free("busy-07:00");
      return result;
    } } as unknown as D1Database;
    const posts = f.posts();
    expect(await f.sweep({ db })).toMatchObject({ error: "minimo_local_changed" });
    expect(f.posts()).toBe(posts);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
    f.free("local-kyoto");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("16:00"));
  });

  it("settles a write that an older version made on a held day, without its rights", async () => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    f.sqlite.exec("UPDATE minimo_schedule_state SET pending_owned_json = NULL");
    f.free("local-kyoto");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: 0, reopened: 0, error: undefined });
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
    expect(f.settles()).toEqual([settled("verified")]);
    expect(f.accepts()).toEqual([]);
  });

  it("keeps the right to a later start when the write reopened two that the cutoff had taken", async () => {
    const f = await sweptDay();
    f.free("local-kyoto");
    await f.sweep();
    f.remote.set(remoteKey, jst("11:30", "12:00", "13:00", "16:00", "18:00"));
    for (const time of ["03:00", "05:00", "09:00"]) f.occupy(time);
    await f.sweep();
    expect(f.remote.get(remoteKey)).toEqual(jst("16:00"));
    expect(f.baseline()).toMatchObject({ owned_json: owned("02:30", "03:00", "04:00", "09:00") });
    // The stylist takes no booking for 12:30 or earlier any more, so Minimo leaves two of the three reopened starts off its
    // list. That is nearer to the list before the write, but only a person could have opened 13:00 there.
    const cutoff: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      if (init?.method !== "GET" || !new URL(String(input)).pathname.endsWith("/schedule")) return response;
      const body = await response.json() as { entries: { schedule: string[] }[] };
      body.entries[0].schedule = body.entries[0].schedule.filter(slot => slot > `${day} 12:30:00`);
      return Response.json(body);
    };
    f.free("busy-03:00");
    f.free("busy-05:00");
    expect(await f.sweep({ fetchImpl: cutoff })).toMatchObject({ error: "minimo_write_unverified" });
    expect(await f.sweep({ fetchImpl: cutoff })).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("09:00") });
    expect(f.accepts()).toEqual([]);
    f.free("busy-09:00");
    expect(await f.sweep({ fetchImpl: cutoff })).toMatchObject({ outcome: "complete", reopened: 1, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("13:00", "16:00", "18:00"));
  });

  it("takes no change for a person's that the cutoff and a lost write explain, and never opens that start again", async () => {
    const f = await sweptDay();
    f.free("local-kyoto");
    await f.sweep();
    f.remote.set(remoteKey, jst("11:30", "12:00", "17:00", "18:00"));
    for (const time of ["08:00", "10:00"]) f.occupy(time);
    await f.sweep();
    expect(f.baseline()).toMatchObject({ owned_json: owned("08:00", "09:00") });
    // The write closes 11:30 and reopens 17:00. Then 12:00 alone is open: either a person closed 17:00 within minutes, or the
    // write never arrived and the cutoff took 11:30.
    f.free("busy-08:00");
    f.occupy("01:45");
    expect(await f.sweep({ fetchImpl: f.onReadBack(() => jst("13:30")) })).toMatchObject({ error: "minimo_write_unverified" });
    expect(f.remote.get(remoteKey)).toEqual(jst("12:00", "17:00"));
    f.remote.set(remoteKey, jst("12:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.accepts()).toEqual([]);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("09:00") });
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("12:00"));
  });

  it("takes no change for a person's when the cutoff took one of the starts that a lost write was closing", async () => {
    const f = await sweptDay();
    f.free("local-kyoto");
    await f.sweep();
    f.remote.set(remoteKey, jst("11:30", "12:00", "15:00", "18:00"));
    f.occupy("09:00");
    await f.sweep();
    expect(f.baseline()).toMatchObject({ owned_json: owned("09:00") });
    f.occupy("03:00");
    f.answerPosts("200-not-applied");
    expect(await f.sweep()).toMatchObject({ error: "minimo_write_unverified" });
    f.answerPosts("204");
    f.remote.set(remoteKey, jst("12:00", "15:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: 1, error: undefined });
    expect(f.accepts()).toEqual([]);
    expect(f.remote.get(remoteKey)).toEqual(jst("15:00"));
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("03:00", "09:00") });
  });

  it("ends the rights of every stylist whose starts a person may have changed, and of nobody else", () => {
    const at = (time: string) => `${day}T${time}:00.000Z`;
    const list = (starts: Record<string, string[]>) => ({ date: day, entries: Object.entries(starts)
      .map(([staffId, times]) => ({ staffId, openSlots: times.map(at), reservations: [] })) });
    const rights = (starts: Record<string, string[]>) => Object.fromEntries(Object.entries(starts).map(([id, times]) => [id, times.map(at)]));
    // The write reopens a's 07:00 and closes b's 07:00. Then a person closes one of the two, or the write was lost: the list
    // looks the same, and only c is out of it.
    const row = {
      snapshot_json: JSON.stringify(list({ a: ["03:00"], b: ["03:00", "07:00"], c: ["03:00"] })),
      owned_json: JSON.stringify(rights({ a: ["07:00", "09:00"], b: ["09:00"], c: ["09:00"] })),
      pending_snapshot_json: JSON.stringify(list({ a: ["03:00", "07:00"], b: ["03:00"], c: ["03:00"] })),
      pending_owned_json: JSON.stringify(rights({ a: ["09:00"], b: ["07:00", "09:00"], c: ["09:00"] }))
    };
    expect(settledDayState(row, list({ a: ["03:00"], b: ["03:00"], c: ["03:00"] }), Date.parse(at("00:00"))))
      .toEqual({ owned: rights({ c: ["09:00"] }), edit: { closed: 1, opened: 0 } });
  });

  it("keeps the right to a later start when the write that reopened today's only one never landed", async () => {
    const f = await sweptDay();
    f.remote.set(remoteKey, jst("13:00", "18:00"));
    f.free("local-kyoto");
    await f.sweep();
    for (const time of ["04:00", "09:00"]) f.occupy(time);
    await f.sweep();
    expect(f.remote.get(remoteKey)).toEqual([]);
    expect(f.baseline()).toMatchObject({ owned_json: owned("04:00", "09:00") });
    f.free("busy-04:00");
    f.answerPosts("200-not-applied");
    expect(await f.sweep()).toMatchObject({ error: "minimo_write_unverified" });
    f.answerPosts("204");
    // Nothing is open, as before the write. That is no cutoff, which would have ended every right to today.
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("09:00") });
  });

  it("counts a person's change although the lost write reopened all that the day owned", async () => {
    const f = await sweptDay();
    f.free("local-kyoto");
    f.answerPosts("200-not-applied");
    expect(await f.sweep()).toMatchObject({ error: "minimo_write_unverified" });
    f.answerPosts("204");
    f.remote.set(remoteKey, jst("16:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.accepts()).toEqual([{ date: day, closed: 1, opened: 0 }]);
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
  });

  it("recognizes a write that never landed by the schedule before it, not by an older sweep's", async () => {
    const f = await sweptDay();
    f.free("local-kyoto");
    await f.sweep();
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
    // The day owns nothing, so a stylist's 11:30 is no divergence and the next write is an ordinary one.
    f.remote.set(remoteKey, jst("11:30", "13:00", "16:00", "18:00"));
    await f.uncertainWrite(false);
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: 1, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("11:30", "13:00", "18:00"));
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: owned("07:00") });
  });

  it.each([
    ["landed with an unclear read-back", "minimo_write_unverified"],
    ["landed without an answer", "server_error"],
    ["never landed", "minimo_write_unverified"]
  ])("never repeats a reopening that %s, because someone may have closed that start again", async (write, error) => {
    const f = await sweptDay();
    f.free("local-kyoto");
    if (write === "never landed") f.answerPosts("200-not-applied");
    if (write === "landed without an answer") f.uncertain();
    expect(await f.sweep({ fetchImpl: f.onReadBack(() => jst("11:00")) })).toMatchObject({ error });
    expect(f.remote.get(remoteKey)).toEqual(write === "never landed" ? jst("16:00", "18:00") : jst("13:00", "16:00", "18:00"));
    f.answerPosts("204");
    // A stylist closes 13:00: Minimo shows the same starts as after a write that never landed.
    f.remote.set(remoteKey, jst("16:00", "18:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("16:00", "18:00"));
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
    // The day owns nothing now, so 13:00 can open in Minimo again without a hold.
    f.remote.set(remoteKey, jst("13:00", "16:00", "18:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", error: undefined });
  });

  it.each([
    ["is three minutes old", 180_000, true],
    ["is a millisecond short of three minutes", 179_999, false],
    ["lies in the future", -3_600_000, false],
    ["cannot be read", Number.NaN, false]
  ])("settles only an old marker: its time %s", async (_, age, settles) => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    f.occupy("09:00");
    f.sqlite.prepare("UPDATE minimo_schedule_state SET updated_at = ?")
      .run(Number.isNaN(age) ? "unknown" : new Date(f.now() - age).toISOString());
    const marker = f.row();
    const posts = f.posts();
    const result = await f.sweep();
    if (settles) {
      expect(result).toMatchObject({ outcome: "complete", closed: 1 });
      expect(f.settles()).toHaveLength(1);
      return;
    }
    expect(result).toMatchObject({ outcome: "attention", closed: 0, error: "minimo_write_review_required" });
    expect(f.row()).toEqual(marker);
    expect(f.posts()).toBe(posts);
    expect(f.settles()).toEqual([]);
  });

  it("does not settle in preview", async () => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    const marker = f.row();
    expect(await f.sweep({ env: { ...f.env, MINIMO_SYNC_MODE: "preview" } })).toMatchObject({ error: "minimo_write_review_required" });
    expect(f.row()).toEqual(marker);
    expect(f.settles()).toEqual([]);
  });

  it.each([
    ["was settled", "status = 'blocked'"],
    ["was written again", "updated_at = '2026-09-29T00:59:59.000Z'"]
  ])("writes nothing over a day that %s after this run read it", async (_, change) => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    f.occupy("09:00");
    const posts = f.posts();
    const db = f.changedAfterRead(`UPDATE minimo_schedule_state SET ${change}`);
    const marker = f.row();
    expect(await f.sweep({ db })).toMatchObject({ closed: 0, error: "minimo_write_review_required" });
    const [column, value] = change.split(" = ");
    expect(f.row()).toEqual({ ...marker, [column]: value.replaceAll("'", "") });
    expect(f.posts()).toBe(posts);
    expect(f.settles()).toEqual([]);
  });

  it.each([
    ["the store's lease is lost", "UPDATE job_leases SET locked_by = 'another-worker' WHERE lease_key = 'minimo:kyoto'"],
    ["its record cannot be written", `CREATE TRIGGER IF NOT EXISTS audit_down BEFORE INSERT ON audit_logs
      WHEN NEW.action = 'minimo_sync_settle' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`]
  ])("keeps the marker when %s before the settlement", async (_, change) => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    f.occupy("09:00");
    const marker = f.row();
    const posts = f.posts();
    expect(await f.sweep({ db: f.changedAfterRead(change) })).toMatchObject({ outcome: "failed", closed: 0 });
    expect(f.row()).toEqual(marker);
    expect(f.posts()).toBe(posts);
    expect(f.settles()).toEqual([]);
  });

  it("records a later settlement of the same date too", async () => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    await f.sweep();
    await f.uncertainWrite(true, "09:00");
    await f.sweep();
    expect(f.settles()).toEqual([settled("verified"), settled("verified")]);
  });

  it("does not take a start with an unreadable time for one that has begun", async () => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    // The plan would match without its damaged start, and the right to 13:00 would stay.
    f.sqlite.exec("UPDATE minimo_schedule_state SET pending_snapshot_json = replace(pending_snapshot_json, '\"openSlots\":[', '\"openSlots\":[\"soon\",')");
    expect(f.row().pending_snapshot_json).toContain("soon");
    await f.sweep();
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
  });

  it.each(["pending_snapshot_json = 'damaged'", "owned_json = '[]'", "pending_owned_json = '[]'"])("holds only the damaged day (%s), so the sweep still reaches the next one", async damage => {
    const f = await sweptDay();
    await f.uncertainWrite(true);
    f.sqlite.exec(`UPDATE minimo_schedule_state SET ${damage}`);
    const marker = f.row();
    expect(await f.sweep()).toMatchObject({ outcome: "attention", dates: 2, error: "minimo_invalid_state" });
    expect(f.row()).toEqual(marker);
  });
});

/** Moves the clock to this Japan time on the day. */
const at = (f: Awaited<ReturnType<typeof sweptDay>>, time: string) => f.advance(Date.parse(`${day}T${time}:00+09:00`) - f.now());

// Minimo takes a start off its list once it has begun. Nobody edited the day then.
describe("Minimo day under way", () => {
  it("still reopens a start after an earlier one has begun and left the list", async () => {
    const f = await sweptDay();
    f.occupy("09:00");
    await f.sweep();
    expect(f.remote.get(remoteKey)).toEqual(jst("16:00"));
    at(f, "16:05");
    f.remote.set(remoteKey, []);
    f.free("busy-09:00");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 1, error: undefined });
    expect(f.remote.get(remoteKey)).toEqual(jst("18:00"));
    expect(f.row().status).toBe("verified");
  });

  it("gives today's rights up in silence once nothing of today is open", async () => {
    const f = await sweptDay();
    f.occupy("09:00");
    await f.sweep();
    at(f, "12:05");
    // 16:00 is gone as well: the last cutoff, or a stylist who goes home. Nobody can tell.
    f.remote.set(remoteKey, []);
    f.free("busy-09:00");
    expect(await f.sweep()).toMatchObject({ outcome: "complete", reopened: 0, error: undefined });
    expect(f.baseline()).toMatchObject({ status: "verified", owned_json: "{}" });
    expect(f.accepts()).toEqual([]);
  });

  it.each(outcomes)("verifies a day whose write %s although a start has begun since", async (_, landed) => {
    const f = await sweptDay();
    at(f, "15:50");
    await f.uncertainWrite(landed, "09:00", "17:00");
    f.remote.set(remoteKey, landed ? [] : jst("18:00"));
    expect(await f.sweep()).toMatchObject({ outcome: "complete", closed: landed ? 0 : 1, error: undefined });
    expect(f.settles()).toEqual([settled("verified")]);
    expect(f.remote.get(remoteKey)).toEqual([]);
  });
});

describe("Minimo read-back", () => {
  it("confirms a write although a start began and left the list while it was read back", async () => {
    const f = await sweptDay();
    at(f, "15:59");
    f.occupy("09:00");
    const fetchImpl = f.onReadBack(() => []);
    const crossing: typeof fetch = async (input, init) => {
      if (init?.method === "GET" && f.posts() === 2) { at(f, "16:00"); f.remote.set(remoteKey, []); }
      return fetchImpl(input, init);
    };
    expect(await f.sweep({ fetchImpl: crossing })).toMatchObject({ closed: 1, error: undefined });
    expect(f.row().status).toBe("verified");
  });

  it("saves a confirmed write although a booking arrived meanwhile", async () => {
    const f = await sweptDay();
    f.occupy("07:00");
    const fetchImpl = f.onReadBack(() => { f.occupy("09:00"); return []; });
    expect(await f.sweep({ fetchImpl })).toMatchObject({ closed: 1, error: "minimo_local_changed" });
    expect(f.row()).toMatchObject({ status: "verified", owned_json: owned("04:00", "07:00"),
      pending_snapshot_json: null, pending_owned_json: null });
    // The booking that arrived meanwhile is the next sweep's.
    expect(f.remote.get(remoteKey)).toEqual(jst("18:00"));
    expect(await f.sweep()).toMatchObject({ closed: 1 });
    expect(f.remote.get(remoteKey)).toEqual([]);
  });

  it("saves a write whose open starts match although a Minimo reservation changed meanwhile", async () => {
    const f = await sweptDay();
    f.occupy("07:00");
    const fetchImpl: typeof fetch = async (input, init) => {
      const response = await f.fetchImpl(input, init);
      // The day's booking moves to negotiation between the POST, which sends no reservations, and its read-back.
      if (init?.method === "POST" && String(input).endsWith("/schedule")) f.booking("10:00", 3);
      return response;
    };
    expect(await f.sweep({ fetchImpl })).toMatchObject({ outcome: "complete", closed: 1, error: undefined });
    expect(f.row()).toMatchObject({ status: "verified", owned_json: owned("04:00", "07:00"),
      pending_snapshot_json: null, pending_owned_json: null });
  });

  it("leaves the day uncertain when Minimo differs from the plan, whatever changed here", async () => {
    const f = await sweptDay();
    f.occupy("07:00");
    const fetchImpl = f.onReadBack(() => { f.occupy("09:00"); return jst("11:00"); });
    expect(await f.sweep({ fetchImpl })).toMatchObject({ closed: 0, error: "minimo_write_unverified" });
    expect(f.row().status).toBe("pending");
  });
});
