import { useCallback, useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";

type CalendarSwitchSnapshot = Readonly<{
  meSeq: number;
  meDirect: boolean | null;
  settingsSeq: number;
  settingsDirect: boolean | null;
  rescheduleLatchedAt: number | null;
  directLatchedAt: number | null;
  contractUnsupported: boolean;
}>;

const INITIAL_SNAPSHOT: CalendarSwitchSnapshot = {
  meSeq: 0,
  meDirect: null,
  settingsSeq: 0,
  settingsDirect: null,
  rescheduleLatchedAt: null,
  directLatchedAt: null,
  contractUnsupported: false,
};

type Entry = {
  seq: number;
  snapshot: CalendarSwitchSnapshot;
  listeners: Set<() => void>;
};

const entries = new WeakMap<QueryClient, Entry>();

function entryFor(client: QueryClient): Entry {
  let entry = entries.get(client);
  if (!entry) {
    entry = { seq: 0, snapshot: INITIAL_SNAPSHOT, listeners: new Set() };
    entries.set(client, entry);
  }
  return entry;
}

function updateSnapshot(entry: Entry, patch: Partial<CalendarSwitchSnapshot>): void {
  entry.snapshot = { ...entry.snapshot, ...patch };
  for (const listener of entry.listeners) listener();
}

export async function trackAuthMeFetch<
  T extends { ok: true; calendarV2?: boolean; calendarV2DirectManipulation?: boolean },
>(client: QueryClient, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const entry = entryFor(client);
  const startedSeq = ++entry.seq;
  const data = await run();
  if (!signal?.aborted && data.ok === true && startedSeq > entry.snapshot.meSeq) {
    updateSnapshot(entry, {
      meSeq: startedSeq,
      meDirect: data.calendarV2 === true && data.calendarV2DirectManipulation === true,
    });
  }
  return data;
}

export async function trackSettingsFetch<
  T extends { ok: boolean; calendarV2DirectManipulation?: boolean },
>(client: QueryClient, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const entry = entryFor(client);
  const startedSeq = ++entry.seq;
  const data = await run();
  if (!signal?.aborted && data.ok === true && startedSeq > entry.snapshot.settingsSeq) {
    updateSnapshot(entry, {
      settingsSeq: startedSeq,
      settingsDirect: data.calendarV2DirectManipulation === true,
    });
  }
  return data;
}

export function markRescheduleUnavailable(client: QueryClient): void {
  const entry = entryFor(client);
  updateSnapshot(entry, { rescheduleLatchedAt: ++entry.seq });
}

export function markRescheduleContractUnsupported(client: QueryClient): void {
  const entry = entryFor(client);
  updateSnapshot(entry, { contractUnsupported: true });
}

export function markDirectUnavailable(client: QueryClient): void {
  const entry = entryFor(client);
  updateSnapshot(entry, { directLatchedAt: ++entry.seq });
}

export function useCalendarSwitchState(client: QueryClient): CalendarSwitchSnapshot {
  const subscribe = useCallback((listener: () => void) => {
    const entry = entryFor(client);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }, [client]);
  const getSnapshot = useCallback(() => entryFor(client).snapshot, [client]);
  return useSyncExternalStore(subscribe, getSnapshot, () => INITIAL_SNAPSHOT);
}
