import { describe, expect, it, vi } from "vitest";
import { createMinimoFixture } from "./helpers/minimo";
import { parseMinimoConfig } from "../src/minimo/config";
import { createDevice, providerFor } from "../src/minimo/connector";
import { runMinimoSync } from "../src/minimo/sync";

function setup(mode: "preview" | "apply" = "apply", write = true) {
  const f = createMinimoFixture(mode);
  let tick = f.now();
  const now = () => { tick = Math.max(tick + 1, f.now()); return tick; };
  const accounts = f.accounts.map(({ password, ...account }, i) => ({
    ...account, connectorKey: btoa(String.fromCharCode(56 + i).repeat(32))
  }));
  const checkpoints = new Map<string, number>();
  let held = false;
  const services = accounts.map(({ connectorKey }, i) => createDevice({
    connectorKey, account: f.accounts[i], write, fetchImpl: f.fetchImpl, pace: f.pace, now,
    isHeld: () => held,
    onFailure(_store, error) { if (error.code === "challenge") held = true; },
    checkpoint(store, at) {
      if (at <= (checkpoints.get(store) ?? 0)) throw new Error("replay");
      checkpoints.set(store, at);
    }
  }));
  const history: Request[] = [];
  const fetcher = vi.fn(async (request: Request) => {
    history.push(new Request(request.clone() as Request));
    const store = request.headers.get("x-minimo-store");
    return services[accounts.findIndex(a => a.storeId === store)](request);
  });
  const config = { ...f.env, MINIMO_CONNECTOR: { fetch: fetcher }, MINIMO_ACCOUNTS_JSON: JSON.stringify(accounts) };
  const run = () => runMinimoSync({ ...f, env: config, db: f.db as unknown as D1Database, now, fetchImpl: vi.fn() });
  const client = () => providerFor({ account: accounts[0], now }, config.MINIMO_CONNECTOR, mode);
  return { f, accounts, config, history, services, fetcher, run, client, now };
}

describe("Minimo private device", () => {
  it("prevents a second salon login when a challenge response could not reach the scheduler", async () => {
    const { f, services, accounts, client, fetcher, now } = setup();
    try {
      vi.mocked(f.fetchImpl).mockResolvedValueOnce(new Response(null, { status: 202, headers: { "x-amzn-waf-action": "challenge" } }));
      fetcher.mockImplementationOnce(async request => {
        await services[0](request);
        throw new Error("reply lost");
      });
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "network_error" });
      f.advance(3600_000);
      const other = providerFor({ account: accounts[1], now }, { fetch: fetcher }, "preview");
      await expect(other.getStaffIds()).rejects.toMatchObject({ code: "network_error" });
      expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    } finally { f.db.sqlite.close(); }
  });

  it("classifies the device's own wait limit as a timeout that takes a cooldown", async () => {
    const { f, client, fetcher, now } = setup();
    const real = AbortSignal.timeout.bind(AbortSignal);
    const timer = vi.spyOn(AbortSignal, "timeout").mockImplementationOnce(() => real(60));
    try {
      fetcher.mockImplementationOnce(() => new Promise<Response>(() => {}));
      await expect(client().getStaffIds(now() + 35_000)).rejects.toMatchObject({ code: "timeout" });
    } finally { timer.mockRestore(); f.db.sqlite.close(); }
  });
  it("checks deployment configuration before taking a lease or recording a provider hold", async () => {
    const { f, config, run } = setup();
    try {
      Reflect.deleteProperty(config, "MINIMO_CONNECTOR");
      await expect(run()).rejects.toThrow("minimo_connector_unavailable");
      expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_sync_state").get()).toEqual({ n: 0 });
      const off = await runMinimoSync({ db: f.db as unknown as D1Database, env: { ...config, MINIMO_SYNC_MODE: "off" } });
      expect(off).toEqual({ mode: "off", stores: [] });
      expect(f.requests).toHaveLength(0);
    } finally { f.db.sqlite.close(); }
  });
  it("cancels a stalled device response body even if the service ignores the request signal", async () => {
    const { f, client, now, fetcher } = setup();
    const cancel = vi.fn();
    try {
      fetcher.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(30)); }, cancel
      })));
      await expect(client().getStaffIds(now() + 150)).rejects.toMatchObject({ code: "aborted" });
      expect(cancel).toHaveBeenCalledOnce();
    } finally { f.db.sqlite.close(); }
  }, 1500);

  it("rounds a fractional share of the outbound deadline down before sending it", async () => {
    const { f, client, now } = setup();
    try {
      await expect(client().getStaffIds(now() + 29998.25)).resolves.toEqual(["artist-kyoto"]);
    } finally { f.db.sqlite.close(); }
  });

  it("rejects duplicate, stale, tampered and wrong-store calls without touching the salon", async () => {
    const { f, services, client, history, fetcher } = setup();
    try {
      await client().getStaffIds();
      const sent = f.requests.length;
      expect((await services[1](history[0].clone() as Request)).status).toBe(403);
      expect((await services[0](history[0].clone() as Request)).status).toBe(403);
      fetcher.mockImplementationOnce(request => services[0](new Request(request, { body: new Uint8Array(32) })));
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "invalid_response" });
      fetcher.mockImplementationOnce(request => { f.advance(70_000); return services[0](request); });
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "invalid_response" });
      expect(f.requests).toHaveLength(sent);
    } finally { f.db.sqlite.close(); }
  });

  it("does not accept a different request's reply or fall back on a lost connection", async () => {
    const { f, services, client, fetcher, now } = setup();
    try {
      let captured!: Response;
      fetcher.mockImplementationOnce(async request => {
        const res = await services[0](request);
        captured = res.clone() as Response;
        return res;
      });
      await client().getStaffIds();
      const sent = f.requests.length;
      fetcher.mockResolvedValueOnce(captured);
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "invalid_response" });
      fetcher.mockRejectedValueOnce(new Error("private transport unavailable"));
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "network_error" });
      fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "network_error" });
      await expect(client().getStaffIds(now())).rejects.toMatchObject({ code: "aborted" });
      expect(f.requests).toHaveLength(sent);
    } finally { f.db.sqlite.close(); }
  });

  it.each([["preview", true], ["apply", false]] as const)("enforces both write switches (%s, %s)", async (mode, write) => {
    const { f, client } = setup(mode, write);
    try {
      const provider = client();
      const day = await provider.getSchedule("2026-09-29");
      await expect(provider.postSchedule(day)).rejects.toMatchObject({ code: "invalid_response" });
      expect(f.requests.filter(r => r.path.endsWith("/schedule"))).toHaveLength(1);
    } finally { f.db.sqlite.close(); }
  });

  it("requires a matching fresh snapshot and mapped staff", async () => {
    const { f, client } = setup();
    try {
      const provider = client();
      await expect(provider.getBookableMenuDurations("unknown")).rejects.toMatchObject({ code: "invalid_response" });
      expect(f.requests).toHaveLength(0);
      const day = await provider.getSchedule("2026-09-29");
      day.entries[0].staffId = "other";
      await expect(provider.postSchedule(day)).rejects.toMatchObject({ code: "invalid_response" });
      const later = await provider.getSchedule("2026-09-30");
      f.advance(60_000);
      await expect(provider.postSchedule(later)).rejects.toMatchObject({ code: "invalid_response" });
      expect(f.requests.some(r => r.method === "POST" && r.path.endsWith("/schedule"))).toBe(false);
      await expect(provider.getReservation("shared-booking")).resolves.toMatchObject({ id: "shared-booking" });
    } finally { f.db.sqlite.close(); }
  });

  it("persists a challenge across accounts and subsequent runs", async () => {
    const { f, run } = setup();
    try {
      vi.mocked(f.fetchImpl).mockResolvedValueOnce(new Response(null, { status: 202, headers: { "x-amzn-waf-action": "challenge" } }));
      expect((await run()).stores[0]).toMatchObject({ outcome: "failed", error: "challenge" });
      f.advance(3600_000);
      await run();
      expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    } finally { f.db.sqlite.close(); }
  });

  it("records a challenge and its cooldown on the device before returning the response", async () => {
    const { f, accounts, now } = setup();
    try {
      f.throttle("7200", true);
      const onFailure = vi.fn();
      const device = createDevice({ account: f.accounts[0], connectorKey: accounts[0].connectorKey,
        write: false, now, checkpoint() {}, onFailure, isHeld: () => false, fetchImpl: f.fetchImpl, pace: f.pace });
      const client = providerFor({ account: accounts[0], now }, { fetch: device }, "preview");
      await expect(client.getStaffIds()).rejects.toMatchObject({ code: "challenge", status: 429, retryAfterMs: 7200_000 });
      expect(onFailure).toHaveBeenCalledWith("kyoto", { code: "challenge", status: 429, retryAfterMs: 7200_000 });
    } finally { f.db.sqlite.close(); }
  });

  it("checks identity again without another login after a transient provider error", async () => {
    const { f, client } = setup();
    try {
      await client().getStaffIds();
      vi.mocked(f.fetchImpl).mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "server_error" });
      f.advance(31 * 60_000);
      await client().getStaffIds();
      expect(f.requests.filter(r => r.path.endsWith("/accounts"))).toHaveLength(2);
      expect(f.requests.filter(r => r.path.endsWith("/login") && r.method === "POST")).toHaveLength(1);
    } finally { f.db.sqlite.close(); }
  });

  it("does not accept an oversized reply, a different salon or an expired snapshot", async () => {
    const { f, accounts, now, client, fetcher } = setup();
    try {
      const other = providerFor({ account: { ...accounts[0], salonId: "wrong" }, now }, { fetch: fetcher }, "preview");
      await expect(other.getStaffIds()).rejects.toMatchObject({ code: "invalid_response" });
      expect(f.requests).toHaveLength(0);
      fetcher.mockResolvedValueOnce(new Response(new Uint8Array(4_194_305)));
      await expect(client().getStaffIds()).rejects.toMatchObject({ code: "body_too_large" });
      const device = client();
      await device.getStaffIds();
      f.advance(60_000);
      await device.getStaffIds();
      expect(f.requests.filter(r => r.path.endsWith("/accounts"))).toHaveLength(2);
      expect(f.requests.filter(r => r.path.endsWith("/login") && r.method === "POST")).toHaveLength(1);
    } finally { f.db.sqlite.close(); }
  });

  it("keeps a pending day after the provider accepts a write but the acknowledgement is lost", async () => {
    const { f, run } = setup();
    try {
      f.uncertain();
      await run();
      const pending = f.db.sqlite.prepare("SELECT date FROM minimo_schedule_state WHERE status='pending'").all();
      expect(pending.length).toBeGreaterThan(0);
    } finally { f.db.sqlite.close(); }
  });
  it("keeps credentials exclusive and scoped to one store", () => {
    const { config, accounts, f } = setup();
    try {
      expect(parseMinimoConfig(config).accounts[0]).not.toHaveProperty("password");
      for (const rows of [[{ ...accounts[0], password: "other" }], [{ ...accounts[0], connectorKey: "short" }],
        [{ ...accounts[0], connectorKey: config.MINIMO_SESSION_KEY }], [accounts[0], { ...accounts[1], connectorKey: accounts[0].connectorKey }]]) {
        expect(() => parseMinimoConfig({ ...config, MINIMO_ACCOUNTS_JSON: JSON.stringify(rows) })).toThrow();
      }
      expect(() => providerFor({ account: accounts[0] }, undefined, "apply")).toThrow();
    } finally { f.db.sqlite.close(); }
  });

  it.each(["preview", "apply"] as const)("runs the four-store %s through the existing scheduler", async mode => {
    const { f, run, history } = setup(mode);
    try {
      const result = await run();
      expect(result.stores.map(s => s.outcome)).toEqual(Array(4).fill("complete"));
      expect(history.length).toBeGreaterThan(12);
      expect(f.requests.some(r => r.method === "POST" && r.path.endsWith("/schedule"))).toBe(mode === "apply");
      expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM external_blocks WHERE source='minimo'").get())
        .toEqual({ n: mode === "apply" ? 4 : 0 });
      expect(f.db.sqlite.prepare("SELECT COUNT(*) AS n FROM minimo_sync_state WHERE session_ciphertext IS NOT NULL").get())
        .toEqual({ n: 0 });
      expect(await history[0].text()).not.toContain("salon-kyoto");
    } finally { f.db.sqlite.close(); }
  });
});
