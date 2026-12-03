import type { Layers } from "./body";
import type { CalendarView } from "./columns";
import { parseDensity, type Density } from "./density";

/**
 * Where the calendar was when the staff went to a customer's chart, kept in the
 * calendar's own history entry for the way back (UX-12, spec 008 T007): the
 * shown date, the view chosen and a day opened from a week heading, 表示する予定,
 * the open booking and the scroll (in pixels, so with the display density it was
 * read in: the grid's scale may differ when it comes back). The view and the layers are also saved on the
 * device; carried here too, they come back where the device cannot save. No
 * names, phones or other personal data: the login is kept only as a fingerprint.
 * The store selected is kept as its id, outside the scope: a store switched on the
 * chart is selected again on the way back (T015); the page checks it still can.
 */
type CalendarReturnContext = Readonly<{
  scope: string;
  storeId: string | null;
  date: string;
  view: CalendarView;
  dayFromWeek: boolean;
  layers: Layers;
  reservationId: string;
  scrollTop: number;
  scrollLeft: number;
  // Absent in an older record, which was always the compact density.
  density?: Density;
}>;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// FNV-1a. It only has to tell this tab's logins and stores apart, and keeps the
// login's email out of the history entry.
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
  return (hash >>> 0).toString(16);
}

/** The context's scope: the calendar's scope, which is the login. */
export function calendarReturnScope(calendarScope: string): string {
  return fingerprint(calendarScope);
}

/** The history state that carries the context to the chart and back. */
export function calendarReturnState(context: CalendarReturnContext) {
  return { calendarV2Context: context };
}

/** Whether a history state carries a context at all, whoever's and however formed. */
export function hasCalendarReturnState(raw: unknown): raw is { calendarV2Context: unknown } {
  return typeof raw === "object" && raw !== null && "calendarV2Context" in raw;
}

const isOffset = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The saved context, or null when there is none or it is malformed or another login's. */
export function readCalendarReturnContext(raw: unknown, scope: string): CalendarReturnContext | null {
  if (!hasCalendarReturnState(raw)) return null;
  const value: unknown = raw.calendarV2Context;
  if (typeof value !== "object" || value === null) return null;
  const saved = value as Record<string, unknown>;
  const { storeId, date, view, dayFromWeek, reservationId, scrollTop, scrollLeft } = saved;
  const layers = (typeof saved.layers === "object" && saved.layers !== null ? saved.layers : {}) as Record<string, unknown>;
  if (
    saved.scope !== scope ||
    // Null is all stores. Also keeps the id safe to compare and to pass to the store switch.
    (storeId !== null && (typeof storeId !== "string" || !ID_PATTERN.test(storeId))) ||
    // Only the form toISOString() writes, in 2000-2999, so the period and both neighbours keep four-digit JST day keys (formatJstDate does not pad; the API takes no other).
    // The round trip turns away dates the engine rolls over to another day (02-30, T24:00).
    typeof date !== "string" || !/^2\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date ||
    (view !== "list" && view !== "day" && view !== "week" && view !== "month") ||
    typeof dayFromWeek !== "boolean" ||
    typeof layers.pending !== "boolean" || typeof layers.google !== "boolean" ||
    // Also keeps the id safe to put in a selector and an API path.
    typeof reservationId !== "string" || !ID_PATTERN.test(reservationId) ||
    !isOffset(scrollTop) || !isOffset(scrollLeft)
  ) return null;
  const density = parseDensity(saved.density);
  return {
    scope, storeId: storeId as string | null, date, view, dayFromWeek, layers: { pending: layers.pending, google: layers.google }, reservationId, scrollTop, scrollLeft,
    ...(density && { density }),
  };
}
