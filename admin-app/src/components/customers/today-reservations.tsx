import { ChevronDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useReservations } from "@/hooks/use-reservations";
import { useStores } from "@/hooks/use-stores";
import { V2_NEUTRAL_BADGE, v2StatusBadge } from "@/components/schedule/reservation-look";
import { formatDateDisplay, formatJstDate, formatTime, isScheduleVisibleReservationStatus, statusLabel } from "@/lib/timeline";
import { cn } from "@/lib/utils";

// Today's reservations beside the V2 chart (spec 008 T015c, DESIGN.md §6): a left column from lg up,
// a toggle list below it. The server decides what this login may see; this only filters and orders.
type Props = {
  customerId: string;
  reservationId: string | null;
  onSelect: (customerId: string, reservationId: string) => void;
  // The chart opened again for another customer's reservation picked in this list, so focus goes back to it.
  focusOnOpen?: boolean;
};

const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;

// Re-reads the clock at the next JST midnight and when the tab comes back, so a chart left open overnight moves to the new day.
function useNow() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => { setNow(new Date()); arm(); }, DAY_MS - ((Date.now() + JST_OFFSET_MS) % DAY_MS) + 1000);
    };
    const onVisible = () => { if (!document.hidden) setNow(new Date()); };
    arm();
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, []);
  return now;
}

export function TodayReservations({ customerId, reservationId, onSelect, focusOnOpen = false }: Readonly<Props>) {
  const now = useNow();
  const { data, isPending, isError, refetch } = useReservations(formatJstDate(now));
  const { selectedStoreId } = useStores();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  const currentRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const focusPending = useRef(focusOnOpen);
  useEffect(() => {
    if (!focusPending.current || isPending) return;
    focusPending.current = false;
    // Only where focus fell with the old chart: never away from where the user went while the list loaded.
    if (document.activeElement && document.activeElement !== document.body) return;
    // Below lg the toggle. From lg up it is hidden and focus() does nothing, so the picked (now current) item,
    // or the column itself when the list failed or does not hold that item.
    for (const target of [toggleRef.current, currentRef.current, asideRef.current]) {
      target?.focus();
      if (target && document.activeElement === target) break;
    }
  }, [isPending]);
  // A press or a focus move while the list loads means the user went on: even a press on the page,
  // which leaves focus on the body, cancels the move.
  useEffect(() => {
    if (!focusPending.current) return;
    const cancel = () => { focusPending.current = false; };
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("focusin", cancel, true);
    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("focusin", cancel, true);
    };
  }, []);

  const items = (data?.reservations ?? [])
    .filter((r) => isScheduleVisibleReservationStatus(r.status) && (!selectedStoreId || r.storeId === selectedStoreId))
    .sort((a, b) => a.startAt.localeCompare(b.startAt));
  const currentId = reservationId ?? items.find((r) => r.customerId === customerId)?.id ?? null;
  const showStore = !selectedStoreId;

  let body;
  if (isPending) body = <p className="text-sm text-cal-text-secondary">読み込み中…</p>;
  else if (isError) {
    body = (
      <div className="space-y-2 text-sm">
        <p>今日の予約を取得できませんでした。</p>
        <Button variant="outline" size="sm" className="border-cal-outline" onClick={() => void refetch()}>もう一度試す</Button>
      </div>
    );
  } else if (items.length === 0) body = <p className="text-sm text-cal-text-secondary">今日の予約はありません</p>;
  else {
    body = (
      <ul className="space-y-1">
        {items.map((r) => {
          const current = r.id === currentId;
          const badge = v2StatusBadge(r.status);
          const content = (
            <>
              <span className="flex items-baseline gap-2">
                <span className="shrink-0 tabular-nums">{formatTime(r.startAt)}</span>
                <span className="min-w-0 truncate font-semibold">{r.customerDisplayName}</span>
              </span>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                <span className={current ? undefined : "text-cal-text-secondary"}>{r.serviceName}</span>
                {showStore && <span className={current ? undefined : "text-cal-text-secondary"}>{r.storeName}</span>}
                {r.status !== "confirmed" && (
                  <Badge variant="outline" className={current && badge === V2_NEUTRAL_BADGE ? "border-cal-outline bg-cal-surface text-cal-text" : badge}>
                    {statusLabel(r.status)}
                  </Badge>
                )}
              </span>
            </>
          );
          const cls = cn("block w-full rounded-lg px-3 py-2 text-left", current ? "bg-cal-selected text-cal-on-selected" : "text-cal-text");
          return (
            <li key={r.id}>
              {r.customerId ? (
                // A pick closes the list. Below lg that hides the picked button, so focus goes to the toggle (hidden
                // from lg up, where focus stays put). Only the chart's own reservation is not picked again; without
                // one, the highlighted item of the open customer becomes it.
                <button ref={current ? currentRef : undefined} type="button" aria-current={current ? "true" : undefined} className={cn(cls, "min-h-11", !current && "hover:bg-cal-selected/10")} onClick={() => { setOpen(false); toggleRef.current?.focus(); if (r.id !== reservationId) onSelect(r.customerId, r.id); }}>
                  {content}
                </button>
              ) : <div className={cls}>{content}</div>}
            </li>
          );
        })}
      </ul>
    );
  }

  return (
    <aside ref={asideRef} tabIndex={-1} aria-label="今日の予約" data-testid="today-reservations" className="mb-4 min-w-0 text-cal-text lg:sticky lg:top-4 lg:mb-0 lg:max-h-[calc(100dvh-2rem)] lg:w-64 lg:shrink-0 lg:overflow-y-auto">
      <Button ref={toggleRef} type="button" variant="outline" className="min-h-11 w-full justify-between border-cal-outline lg:hidden" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((v) => !v)}>
        {isPending || isError ? "今日の予約" : `今日の予約（${items.length}件）`}
        <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0", open && "rotate-180")} />
      </Button>
      <div id={panelId} className={cn("mt-2 rounded-[24px] border border-cal-grid bg-cal-surface p-3 lg:mt-0 lg:block", open ? "block" : "hidden")}>
        <h2 className="text-base font-semibold">今日の予約</h2>
        <p className="mb-2 text-sm text-cal-text-secondary">{formatDateDisplay(now)}</p>
        {body}
      </div>
    </aside>
  );
}
