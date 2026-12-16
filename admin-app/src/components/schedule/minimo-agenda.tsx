import { clipToDay } from "@/components/calendar-v2/geometry";
import { gridTime, spanLabel } from "@/components/calendar-v2/labels";
import { cn } from "@/lib/utils";
import type { ExternalBlock } from "@/types/api";
import { V2_TEXT, type ReservationLook } from "./reservation-look";

// Keep these rows after ordinary bookings: a late block response must not shift a restored booking.
export function renderMinimoAgenda(blocks: readonly ExternalBlock[], dayKey: string, storeId: string | null, look?: ReservationLook | "week") {
  const seen = new Set<string>();
  const rows = blocks.flatMap((block) => {
    if (block.source !== "minimo" || block.status !== "active" || (storeId && block.storeId !== storeId) || seen.has(block.id)) return [];
    const span = clipToDay(block.startAt, block.endAt, dayKey);
    if (!span) return [];
    seen.add(block.id);
    return [{ block, span }];
  });
  if (!rows.length) return null;
  rows.sort((a, b) => a.span.start - b.span.start);
  const v2 = look === "calendar-v2";
  const week = look === "week";
  const card = cn("min-w-0 break-all border", v2 && V2_TEXT, {
    "rounded-[24px] border-cal-grid p-4 text-sm": v2,
    "rounded-md p-3 text-sm": !look,
    "rounded px-1.5 py-1 text-xs": week,
  });
  const list = (
    <ul aria-label="ミニモ予約" className={week ? "space-y-0.5" : "mt-3 space-y-2"}>
      {rows.map(({ block, span }) => (
        <li key={block.id} className={card}>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium">
            <span aria-hidden="true" className="tabular-nums">{gridTime(span.start)}–{gridTime(span.end)}</span>
            <span className="sr-only">{spanLabel(block.startAt, block.endAt)}</span>
            <span className={v2 ? "rounded-md bg-cal-external px-2 py-0.5 text-cal-on-external" : "rounded-md bg-muted px-2 py-0.5"}>ミニモ予約</span>
          </p>
          {block.minimoLabel?.name && <p className="mt-1 font-semibold">{block.minimoLabel.name}</p>}
          {block.minimoLabel?.menu && <p className="mt-1">{block.minimoLabel.menu}</p>}
          <p className="mt-1 text-xs text-muted-foreground">{block.storeName}</p>
        </li>
      ))}
    </ul>
  );
  if (week) return list;
  const Heading = v2 ? "h2" : "h3";
  return (
    <>
      <Heading className={cn("mt-4 border-t pt-3 text-sm font-semibold", v2 ? "border-cal-grid text-cal-text-secondary" : "text-muted-foreground")}>
        ミニモ予約（{rows.length}件）
      </Heading>
      {list}
    </>
  );
}
