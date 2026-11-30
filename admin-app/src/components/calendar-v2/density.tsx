import { createContext, use, useState } from "react";
import { HOUR_PX, WIDE_HOUR_PX } from "./geometry";

const STORAGE_KEY = "admin-calendar-density";

export type Density = "compact" | "wide";

/** The one minute-to-pixel scale everything on the time axis is drawn and measured by (T014c). */
export type CalendarScale = Readonly<{ density: Density; hourPx: number; pxPerMinute: number }>;

export function scaleOf(density: Density): CalendarScale {
  const hourPx = density === "wide" ? WIDE_HOUR_PX : HOUR_PX;
  return { density, hourPx, pxPerMinute: hourPx / 60 };
}

const CalendarScaleContext = createContext<CalendarScale>(scaleOf("compact"));

export const CalendarScaleProvider = CalendarScaleContext.Provider;
export const useCalendarScale = () => use(CalendarScaleContext);

/** A density from untrusted text (storage, a history entry); undefined for anything else. */
export const parseDensity = (value: unknown): Density | undefined => (value === "compact" || value === "wide" ? value : undefined);

// A blocked store (a private window, cleared site data) or a value this version cannot read says nothing.
function savedDensity(): Density | undefined {
  try {
    return parseDensity(localStorage.getItem(STORAGE_KEY));
  } catch {
    return undefined;
  }
}

/**
 * The density, remembered per device like the view (useCalendarView). Compact until chosen.
 * back: the density the chart was left in, used where the device has none to read (it cannot
 * save); not saved again.
 */
export function useCalendarDensity(back?: Density) {
  const [density, setDensity] = useState<Density>(() => savedDensity() ?? back ?? "compact");
  const choose = (next: Density) => {
    setDensity(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // The choice still applies to this visit.
    }
  };
  return [density, choose] as const;
}
