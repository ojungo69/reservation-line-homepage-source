import { decodeJsonPart } from "../admin/access";
import { verifyLineIdToken } from "./line";

import type { WorkerBindings } from "../bindings";

/** One channel of the LINE mini app. Its name is also the path of its pages: "mini" is served under /mini/. */
export type MiniAppEntrance = {
  name: string;
  channelId: string;
  liffId: string;
};

export type LineEntranceEnv = Partial<Pick<WorkerBindings, "LINE_CHANNEL_ID" | "LINE_LIFF_ID" | "LINE_MINI_APP_JSON">>;

// The name of the LIFF app of LINE_CHANNEL_ID in the audit rows. A mini app entrance cannot have it.
const LIFF_ENTRANCE = "liff";
const MINI_APP_NAME = /^mini(?:-[a-z0-9-]+)?$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// LINE's own forms, so that one ID in the place of the other is refused. The LIFF ID is also written into HTML.
const isChannelId = (value: unknown): value is string => typeof value === "string" && /^\d{1,64}$/.test(value);
const isLiffId = (value: unknown): value is string => typeof value === "string" && /^\d{1,64}-\w{1,64}$/.test(value);

const parseMiniApp = (raw: string, env: LineEntranceEnv): MiniAppEntrance[] => {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error("not an object");
  // Every entrance finds its customers under this ID: with a wrong one a blocked customer would be a new one.
  if (!isChannelId(env.LINE_CHANNEL_ID)) throw new Error("no customer key");
  const used = new Set<unknown>([env.LINE_CHANNEL_ID, env.LINE_LIFF_ID]);
  return Object.entries(parsed).map(([name, entry]) => {
    if (!MINI_APP_NAME.test(name) || !isRecord(entry)) throw new Error("not an entrance");
    const { channelId, liffId, channelSecret } = entry;
    if (!isChannelId(channelId) || !isLiffId(liffId) || typeof channelSecret !== "string" || !channelSecret.trim()) {
      throw new Error("incomplete entrance");
    }
    // Two entrances with one ID could not be told apart.
    if (used.has(channelId) || used.has(liffId)) throw new Error("repeated ID");
    used.add(channelId).add(liffId);
    return { name, channelId, liffId };
  });
};

/** The mini app's entrances, without their secrets. A malformed setting turns all of them off, not the LIFF app. */
export const readMiniAppEntrances = (env: LineEntranceEnv): MiniAppEntrance[] => {
  if (!env.LINE_MINI_APP_JSON) return [];
  try {
    return parseMiniApp(env.LINE_MINI_APP_JSON, env);
  } catch {
    // The setting is a secret, and a JSON error quotes what it could not read.
    console.error("line_mini_app_config_invalid");
    return [];
  }
};

// Reads the token before anyone has verified it, only to pick the configured channel that LINE is asked about.
const findEntrance = (env: LineEntranceEnv, idToken: string) => {
  const liff = { name: LIFF_ENTRANCE, channelId: env.LINE_CHANNEL_ID ?? "" };
  const miniApp = readMiniAppEntrances(env);
  // Nothing to pick: LINE judges every token for LINE_CHANNEL_ID, as before the mini app.
  if (miniApp.length === 0) return liff;
  const audience = decodeJsonPart<{ aud?: unknown } | null>(idToken.split(".")[1] ?? "")?.aud;
  return [liff, ...miniApp].find(({ channelId }) => channelId === audience);
};

/** Verifies an ID token of any configured entrance, and says which one it came through. */
export const verifyEntranceIdToken = async (
  env: LineEntranceEnv,
  token: { idToken: string; nonce?: string },
  fetcher: typeof fetch,
  now: () => number
) => {
  const entrance = findEntrance(env, token.idToken);
  if (!entrance) return { ok: false, reason: "invalid_line_audience" } as const;
  const result = await verifyLineIdToken({ ...token, channelId: entrance.channelId }, fetcher, now);
  return result.ok ? { ...result, entrance: entrance.name } : result;
};
