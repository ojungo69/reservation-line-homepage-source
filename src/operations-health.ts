import { WorkerEntrypoint } from "cloudflare:workers";
import type { WorkerBindings } from "./bindings";
import { readMinimoEvents } from "./minimo/events";
import { readMinimoHealth } from "./minimo/health";
import { readAppPushHealth } from "./notifications/apns";
import { readOperationsHealth } from "./operations-health-query";

// Named entrypoints are reached through explicit Service bindings, not the
// default Worker fetch/route. The only output is fixed states, store IDs, dates, times and counts.
export class OperationsHealth extends WorkerEntrypoint<WorkerBindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || !["/job-health", "/minimo-health", "/minimo-events", "/app-push-health"].includes(url.pathname) || url.search) {
      return new Response(null, { status: 404 });
    }
    const headers = { "Cache-Control": "no-store" };
    const answer = async (read: () => Promise<unknown>, unread: object) => {
      try {
        return Response.json(await read(), { headers });
      } catch {
        return Response.json(unread, { status: 503, headers });
      }
    };
    if (url.pathname === "/minimo-health") return answer(() => readMinimoHealth(this.env), { status: "unknown", stores: [] });
    if (url.pathname === "/minimo-events") return answer(async () => ({ events: await readMinimoEvents(this.env.DB) }), { status: "unknown" });
    if (url.pathname === "/app-push-health") return answer(() => readAppPushHealth(this.env), { status: "unknown" });
    try {
      const states = await readOperationsHealth(this.env.DB, this.env);
      const sources = [
        ...(states.calendar ? ["calendar"] : []),
        ...(states.import ? ["google_import"] : []),
        ...(states.notification ? ["notification"] : [])
      ];
      return Response.json(
        { status: sources.length ? "stalled" : "ok", sources },
        { status: sources.length ? 503 : 200, headers }
      );
    } catch {
      return Response.json({ status: "unknown", sources: [] }, { status: 503, headers });
    }
  }
}
