// The V2 calendar's look of the reservation detail and the list card (spec 008 T015a, DESIGN.md §3-4).
// Only the V2 calendar passes look="calendar-v2"; every other screen keeps the default classes.
// Colour is never the only cue: each badge carries its status in words, and the neutral ones
// are an outline and text. Every foreground/background pair here is in test/admin-calendar-tokens.test.ts.
export type ReservationLook = "calendar-v2";

// Text on the detail's glass and on the list card: muted lines take the secondary text token.
export const V2_TEXT = "text-cal-text [&_.text-muted-foreground]:text-cal-text-secondary";
// 主操作: save, open the chart, approve.
export const V2_PRIMARY = "border-transparent bg-cal-primary text-cal-on-primary hover:bg-cal-primary/90 hover:text-cal-on-primary";
// 注意事項: the form of the calendar's own caution (notices.tsx).
export const V2_CAUTION = "rounded-md border border-cal-alert/40 px-3 py-2 text-cal-alert";
// Inputs: 16px or more, radius 8px.
export const V2_INPUT = "rounded-[8px] text-base";

const NEUTRAL_BADGE = "border-cal-outline bg-transparent text-cal-text";
export const V2_CAUTION_BADGE = "border-cal-alert/40 bg-transparent text-cal-alert";
export const V2_NEUTRAL_BADGE = NEUTRAL_BADGE;

export function v2StatusBadge(status: string): string {
  if (status === "confirmed") return "border-transparent bg-cal-confirmed text-cal-on-confirmed";
  // The pending fill is close to the work surface, so it keeps the outline border (DESIGN.md §5).
  if (status === "pending_approval") return "border-cal-outline bg-cal-pending text-cal-on-pending";
  return NEUTRAL_BADGE;
}
