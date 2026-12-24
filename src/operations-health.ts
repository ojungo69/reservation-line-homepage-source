import { WorkerEntrypoint } from "cloudflare:workers";
import type { WorkerBindings } from "./bindings";
import { readMinimoHealth } from "./minimo/health";
import { readAppPushHealth } from "./notifications/apns";
import { readOperationsHealth } from "./operations-health-query";

// Named entrypoints are reached through explicit Service bindings, not the
// default Worker fetch/route. The only output is fixed states, store IDs, held dates, one count and two times.
export class OperationsHealth extends WorkerEntrypoint<WorkerBindings> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || !["/job-health", "/minimo-health", "/app-push-health"].includes(url.pathname) || url.search) {
      return new Response(null, { status: 404 });
    }
    const headers = { "Cache-Control": "no-store" };
    if (url.pathname === "/minimo-health") {
      try {
        return Response.json(await readMinimoHealth(this.env), { headers });
      } catch {
        return Response.json({ status: "unknown", stores: [] }, { status: 503, headers });
      }
    }
    if (url.pathname === "/app-push-health") {
      try {
        return Response.json(await readAppPushHealth(this.env), { headers });
      } catch {
        return Response.json({ status: "unknown" }, { status: 503, headers });
      }
    }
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
