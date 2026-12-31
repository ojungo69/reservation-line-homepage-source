import type { WorkerBindings } from "./bindings";

export const D1_DR_FREEZE_MAINTENANCE_MODE = "d1-dr-freeze";
export const D1_DR_FREEZE_SENTINEL_PATH = "/.well-known/sdj-d1-dr-freeze";
export const D1_DR_FREEZE_HEADER_NAME = "x-sdj-maintenance";
export const D1_DR_FREEZE_RETRY_DELAY_SECONDS = 300;

export function isGoogleImportEnabled(env: Partial<Pick<WorkerBindings, "GOOGLE_IMPORT_ENABLED">>) {
  return env.GOOGLE_IMPORT_ENABLED !== "false";
}

export function isGoogleLiveAvailabilityEnabled(
  env: Partial<Pick<WorkerBindings, "GOOGLE_IMPORT_ENABLED" | "GOOGLE_LIVE_AVAILABILITY_ENABLED">>
) {
  return isGoogleImportEnabled(env) && env.GOOGLE_LIVE_AVAILABILITY_ENABLED === "true";
}

export function isReservationReminderDispatchEnabled(
  env: Partial<Pick<WorkerBindings, "RESERVATION_REMINDER_DISPATCH_ENABLED">>
) {
  return env.RESERVATION_REMINDER_DISPATCH_ENABLED === "true";
}

export function isDailyOpsSummaryDispatchEnabled(
  env: Partial<Pick<WorkerBindings, "DAILY_OPS_SUMMARY_DISPATCH_ENABLED">>
) {
  return env.DAILY_OPS_SUMMARY_DISPATCH_ENABLED === "true";
}

export function isD1DrFreezeMaintenanceMode(
  env: Partial<Pick<WorkerBindings, "MAINTENANCE_MODE" | "EMERGENCY_D1_FREEZE">>
): boolean {
  return (
    env.EMERGENCY_D1_FREEZE === "true" ||
    env.MAINTENANCE_MODE === D1_DR_FREEZE_MAINTENANCE_MODE
  );
}

export function isWorkflowEnabled(
  env: Partial<Pick<WorkerBindings, "WORKFLOW_ENABLED">>
): boolean {
  return env.WORKFLOW_ENABLED === "true";
}

// The redesigned admin calendar (specs/008): enabled in production unless
// explicitly set to "false" (or malformed); staging and local still require "true".
export function isAdminCalendarV2Enabled(
  env: Partial<Pick<WorkerBindings, "ENVIRONMENT" | "ADMIN_CALENDAR_V2_ENABLED">>
): boolean {
  if (env.ENVIRONMENT === "production") {
    return env.ADMIN_CALENDAR_V2_ENABLED === undefined || env.ADMIN_CALENDAR_V2_ENABLED === "true";
  }
  return (env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "local") && env.ADMIN_CALENDAR_V2_ENABLED === "true";
}

// Direct-manipulation kill switch (specs/008 T020): stops drag/resize/range-select
// while keeping V2 UI and versioned form commit active. Requires V2 enabled and
// not explicitly set to "false" (or malformed).
export function isAdminCalendarV2DirectManipulationEnabled(
  env: Partial<Pick<WorkerBindings, "ENVIRONMENT" | "ADMIN_CALENDAR_V2_ENABLED" | "ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED">>
): boolean {
  return (
    isAdminCalendarV2Enabled(env) &&
    (env.ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED === undefined ||
      env.ADMIN_CALENDAR_V2_DIRECT_MANIPULATION_ENABLED === "true")
  );
}

// Reservation menu change (specs/011): on in production, staging and local since PR-C.
// Kept in code, not an env var, so a leftover var cannot toggle it.
export function isReservationMenuChangeEnabled(env: Partial<Pick<WorkerBindings, "ENVIRONMENT">>): boolean {
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "local" || env.ENVIRONMENT === "production";
}

// 90-day notification retention (specs/015-notification-retention): on in production, staging and local since PR-C
// (owner approval of the counted first run, 2026-12-10). Kept in code, not an env var, so a leftover var cannot toggle it.
export function isNotificationRetentionSweepEnabled(env: Partial<Pick<WorkerBindings, "ENVIRONMENT">>): boolean {
  return env.ENVIRONMENT === "staging" || env.ENVIRONMENT === "local" || env.ENVIRONMENT === "production";
}

// The operators' app (specs/030-operator-app-api). Each group of routes is switched on per environment here, not by
// an env var, so turning one on is a reviewed change and a leftover var cannot open it.
// "push" opens no route: it lets the Worker send notices to the app, which also takes a key (src/notifications/apns.ts).
export type AppApiGroup = "read" | "answer" | "change" | "hold" | "adopt" | "register" | "edit" | "profile" | "closure" | "visit" | "find" | "transfer" | "series" | "hours" | "stats" | "push";
const APP_API_GROUPS: Partial<Record<string, readonly AppApiGroup[]>> = {
  local: ["read", "answer", "change", "hold", "adopt", "register", "edit", "profile", "closure", "visit", "find", "transfer", "series", "hours", "stats"],
  staging: ["read", "answer", "change", "hold", "adopt", "register", "edit", "profile", "closure", "visit", "find", "transfer", "series", "hours", "stats"],
  production: ["read", "answer", "change", "hold", "adopt", "register", "edit", "profile", "closure", "visit", "find", "transfer", "series", "hours", "stats"]
};
export const isAppApiEnabled = (env: Partial<Pick<WorkerBindings, "ENVIRONMENT">>, group: AppApiGroup): boolean =>
  APP_API_GROUPS[env.ENVIRONMENT ?? ""]?.includes(group) ?? false;
