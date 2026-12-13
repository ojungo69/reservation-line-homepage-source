export type MinimoStaffMapping = {
  rimaUserId: string;
  resourceId: string;
  maxDurationMinutes: number;
};

export type MinimoAccount = {
  storeId: string;
  salonId: string;
  intervalMinutes: number;
  inboundIntervalMinutes?: number;
  staff: MinimoStaffMapping[];
} & ({ password: string; connectorKey?: never } | { connectorKey: string; password?: never });

export type ConnectorBinding = { fetch(request: Request): Promise<Response> };

function invalid(): never { throw new Error("Invalid Minimo configuration"); }
export const MINIMO_STORE_IDS = new Set(["kyoto", "osaka", "nagoya", "wakayama"]);
// Inbound on every tick takes most of a 180-second run for four busy stores, leaving outbound short of the ~48 seconds a write needs.
export const MINIMO_DEFAULT_INBOUND_MINUTES = 20;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : invalid();
const identifier = (value: unknown): string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\s\u0000-\u0008\u000e-\u001f\u007f]/.test(value)
    ? value : invalid();
const keys = (value: Record<string, unknown>, allowed: string[]): void => {
  if (Object.keys(value).some((name) => !allowed.includes(name))) invalid();
};

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/]{43}=$/.test(value) && btoa(atob(value)) === value;
}

function credentials(row: Record<string, unknown>, used: Set<string>) {
  if (row.connectorKey !== undefined) {
    if (row.password !== undefined || !validKey(row.connectorKey) || used.has(row.connectorKey)) invalid();
    used.add(row.connectorKey);
    return { connectorKey: row.connectorKey };
  }
  const password = row.password;
  if (typeof password !== "string" || !password.trim() || password.length > 1024
    || /[\u0000-\u001f\u007f]/.test(password)) invalid();
  return { password };
}

export function parseMinimoConfig(env: {
  MINIMO_CONNECTOR?: ConnectorBinding;
  MINIMO_SYNC_MODE?: string;
  MINIMO_ACCOUNTS_JSON?: string;
  MINIMO_SESSION_KEY?: string;
}): { mode: "off" | "preview" | "apply"; accounts: MinimoAccount[]; sessionKey: string } {
  const mode = env.MINIMO_SYNC_MODE;
  if (mode === undefined || mode === "" || mode === "off") {
    return { mode: "off", accounts: [], sessionKey: "" };
  }
  if (mode !== "preview" && mode !== "apply") invalid();
  const sessionKey = env.MINIMO_SESSION_KEY;
  if (!validKey(sessionKey)) invalid();
  const used = new Set([sessionKey]);
  const raw = env.MINIMO_ACCOUNTS_JSON;
  if (typeof raw !== "string" || raw.length > 65_536) invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { invalid(); }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 4) invalid();
  const seenStores = new Set<string>();
  const seenSalons = new Set<string>();
  const seenResources = new Set<string>();
  const accounts = parsed.map((value): MinimoAccount => {
    const row = object(value);
    keys(row, ["storeId", "salonId", "password", "connectorKey", "intervalMinutes", "inboundIntervalMinutes", "staff"]);
    const storeId = identifier(row.storeId);
    const salonId = identifier(row.salonId);
    if (!MINIMO_STORE_IDS.has(storeId) || seenStores.has(storeId) || seenSalons.has(salonId)) invalid();
    seenStores.add(storeId);
    seenSalons.add(salonId);
    const auth = credentials(row, used);
    const intervalMinutes = row.intervalMinutes === undefined ? 30 : row.intervalMinutes;
    if (typeof intervalMinutes !== "number" || !Number.isInteger(intervalMinutes)
      || intervalMinutes < 10 || intervalMinutes > 1440) invalid();
    const inboundIntervalMinutes = row.inboundIntervalMinutes === undefined ? MINIMO_DEFAULT_INBOUND_MINUTES : row.inboundIntervalMinutes;
    // Outbound runs only within 20 minutes of a complete inbound pass, so a longer inbound interval would throttle it.
    if (typeof inboundIntervalMinutes !== "number" || !Number.isInteger(inboundIntervalMinutes)
      || inboundIntervalMinutes < 10 || inboundIntervalMinutes > 20) invalid();
    if (!Array.isArray(row.staff) || row.staff.length < 1 || row.staff.length > 20) invalid();
    const seenStaff = new Set<string>();
    const staff = row.staff.map((value): MinimoStaffMapping => {
      const mapping = object(value);
      keys(mapping, ["rimaUserId", "resourceId", "maxDurationMinutes"]);
      const rimaUserId = identifier(mapping.rimaUserId);
      const resourceId = identifier(mapping.resourceId);
      const maxDurationMinutes = mapping.maxDurationMinutes;
      if (seenStaff.has(rimaUserId) || seenResources.has(resourceId)
        || typeof maxDurationMinutes !== "number" || !Number.isInteger(maxDurationMinutes)
        || maxDurationMinutes < 5 || maxDurationMinutes > 720 || maxDurationMinutes % 5 !== 0) invalid();
      seenStaff.add(rimaUserId);
      seenResources.add(resourceId);
      return { rimaUserId, resourceId, maxDurationMinutes };
    });
    return { storeId, salonId, ...auth, intervalMinutes, inboundIntervalMinutes, staff };
  });
  if (accounts.some(a => a.connectorKey) && accounts.some(a => a.password)) invalid();
  return { mode, accounts, sessionKey };
}

export type MinimoStaffPair = Pick<MinimoStaffMapping, "rimaUserId" | "resourceId">;

// localeCompare can tie distinct identifiers with equivalent Unicode spellings.
export function compareMinimoIds(a: string, b: string): number {
  const order = a.localeCompare(b);
  if (order || a === b) return order;
  return a < b ? -1 : 1;
}

export function minimoStaffPairs(staff: MinimoStaffPair[]): MinimoStaffPair[] {
  return staff.map(({ rimaUserId, resourceId }) => ({ rimaUserId, resourceId }))
    .sort((a, b) => compareMinimoIds(a.rimaUserId, b.rimaUserId));
}
