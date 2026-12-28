type FreeNotice =
  | "reservation_confirmed" | "reservation_rejected" | "reservation_time_changed" | "reservation_cancelled_by_admin"
  | "reservation_reminder";

// The notices that go out as LINE's free service message, per environment, each with the "Template name for API use" of
// LINE's Console (specs/032-line-mini-app). In code, as APP_API_GROUPS is, so that turning one on is a reviewed change.
// Empty, or an environment that is not named: no key is taken and every notice is pushed, as before the mini app.
// A row for the reminder also makes the cron send it, to the bookings made in the mini app (src/notifications/reminder-dispatcher.ts).
// Only what is in use belongs here: LINE's review stops at an unused template, and adding one later takes another review.
export const SERVICE_MESSAGE_TEMPLATES: Partial<Record<string, Partial<Record<FreeNotice, string>>>> = {
  staging: {
    reservation_confirmed: "book_request_d_b_ja",
    reservation_rejected: "book_failed_d_b_ja",
    reservation_time_changed: "changereservation_d_ja",
    reservation_cancelled_by_admin: "auto_cancel_d_ja",
    reservation_reminder: "remind_d_b_ja"
  },
  production: {}
};
