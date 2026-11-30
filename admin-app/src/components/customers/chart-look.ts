// The V2 calendar's look of the customer chart (spec 008 T015b). Shared constants (caution, badges,
// primary, inputs) live in ../schedule/reservation-look.ts; these are the chart-only ones.
// Every foreground/background pair is in test/admin-calendar-tokens.test.ts.

// Work surface card: radius 24px, the calendar's grid edge, cal-surface so cal-text pairs hold.
export const V2_CHART_CARD = "rounded-[24px] border border-cal-grid bg-cal-surface p-4 sm:p-5";
export const V2_CHART_TAB = "data-[state=active]:bg-cal-primary data-[state=active]:text-cal-on-primary";
// Secondary (outline) actions keep their shape; only the edge takes the calendar's outline token.
export const V2_OUTLINE = "border-cal-outline";
export const V2_LINK = "text-cal-primary";
