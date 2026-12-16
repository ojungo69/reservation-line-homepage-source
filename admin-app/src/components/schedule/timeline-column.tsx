import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Reservation, ExternalBlock } from "@/types/api";
import type { TimeSlot } from "@/lib/timeline";
import { getCardStyle } from "@/lib/timeline";
import { layoutLanes } from "../calendar-v2/geometry";
import { ReservationCard } from "./reservation-card";
import { ExternalBlockCard } from "./external-block-card";

type TimelineColumnProps = {
  resourceId: string;
  resourceName: string;
  reservations: Reservation[];
  externalBlocks: ExternalBlock[];
  slots: TimeSlot[];
  // 15分スロット1行の高さ(px)。TimelineGrid から伝播 (standard=40 / compact=24)。
  slotPx: number;
  dayStartMinutes: number;
  dayEndMinutes: number;
  dayDateKey: string;
  initialFocusMinutes?: number;
  onReservationClick: (id: string) => void;
  onSlotClick: (resourceId: string, minutes: number) => void;
  onBlockClick?: (blockId: string) => void;
};

export function TimelineColumn({
  resourceId,
  resourceName,
  reservations,
  externalBlocks,
  slots,
  slotPx,
  dayStartMinutes,
  dayEndMinutes,
  dayDateKey,
  initialFocusMinutes = 9 * 60,
  onReservationClick,
  onSlotClick,
  onBlockClick,
}: Readonly<TimelineColumnProps>) {
  const keyboardHintId = useId();
  const openingIndex = slots.findIndex((slot) => slot.minutes >= initialFocusMinutes);
  const initialIndex = openingIndex < 0 ? Math.max(0, slots.length - 1) : openingIndex;
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const slotRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const cards = useMemo(() => {
    const duration = dayEndMinutes - dayStartMinutes;
    // 同じ時刻の手入力とミニモの両方を残す。最小描画高（1% または22px）も含めて重なりを判定する。
    const minMinutes = Math.max(duration / 100, (22 * 15) / slotPx);
    const entries = [...reservations.map(reservation => ({ reservation })), ...externalBlocks.map(block => ({ block }))];
    return layoutLanes(entries.flatMap((entry) => {
      const { startAt, endAt } = "reservation" in entry ? entry.reservation : entry.block;
      const style = getCardStyle(startAt, endAt, dayStartMinutes, dayEndMinutes, dayDateKey);
      if (!style) return [];
      const start = Math.round(Number.parseFloat(style.top) * duration / 100);
      return [{ item: { entry, style }, start, end: start + Math.max(style.minutes, minMinutes) }];
    }));
  }, [reservations, externalBlocks, dayStartMinutes, dayEndMinutes, dayDateKey, slotPx]);
  const laneCount = cards.reduce((max, card) => Math.max(max, card.lanes), 1);
  useEffect(() => {
    setActiveIndex(initialIndex);
  }, [dayDateKey, resourceId, resourceName, initialFocusMinutes, initialIndex]);
  return (
    <div data-timeline-resource="" className="relative flex flex-1 flex-col border-r last:border-r-0" style={{ minWidth: 120 * laneCount }}>
      {/* Opaque on purpose: a blurred header inside the scroller is re-blurred
          on every scroll frame per column (research R1; iPad battery). */}
      <div className="sticky top-0 z-20 h-[30px] whitespace-nowrap border-b bg-muted px-2 py-1.5 text-center text-xs font-medium">
        {resourceName}
      </div>
      <p id={keyboardHintId} className="sr-only">上下矢印で時刻、左右矢印で担当者を移動します。Home/Endで一日の端へ、Enter/Spaceで予約作成へ進みます。</p>
      <div className="relative flex-1">
        {slots.map((slot, index) => (
          <button
            key={slot.time}
            type="button"
            ref={(element) => { slotRefs.current[index] = element; }}
            className="block w-full border-b border-dashed border-muted-foreground/10 hover:bg-accent/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            style={{ height: slotPx }}
            tabIndex={index === Math.min(activeIndex, slots.length - 1) ? 0 : -1}
            data-slot-minutes={slot.minutes}
            // 高さ=グリッド密度 (15分刻み) そのもの。巡回ゲートの
            // durationExceptions 分類マーカー (reservation-card と同じ)。
            data-duration-geometry=""
            aria-label={`${resourceName} ${slot.time} に予約作成`}
            aria-describedby={keyboardHintId}
            onFocus={() => setActiveIndex(index)}
            onClick={() => onSlotClick(resourceId, slot.minutes)}
            onKeyDown={(e) => {
              let targetIndex: number | null = null;
              if (e.key === "ArrowUp") targetIndex = Math.max(0, index - 1);
              else if (e.key === "ArrowDown") targetIndex = Math.min(slots.length - 1, index + 1);
              else if (e.key === "Home") targetIndex = 0;
              else if (e.key === "End") targetIndex = slots.length - 1;
              if (targetIndex !== null) {
                e.preventDefault();
                slotRefs.current[targetIndex]?.focus();
                return;
              }
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                const column = e.currentTarget.closest("[data-timeline-resource]");
                const adjacent = e.key === "ArrowLeft" ? column?.previousElementSibling : column?.nextElementSibling;
                adjacent?.querySelector<HTMLButtonElement>(`[data-slot-minutes="${slot.minutes}"]`)?.focus();
                return;
              }
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSlotClick(resourceId, slot.minutes);
              }
            }}
          />
        ))}

        {cards.map(({ item: { entry, style }, lane, lanes, span }) => {
          const position = lanes === 1 ? style : {
            ...style,
            left: `calc(${(lane / lanes) * 100}% + 2px)`,
            right: `calc(${((lanes - lane - span) / lanes) * 100}% + 2px)`,
          };
          return "reservation" in entry ? (
            <ReservationCard
              key={`reservation-${entry.reservation.id}`}
              reservation={entry.reservation}
              style={position}
              slotPx={slotPx}
              onClick={onReservationClick}
            />
          ) : (
            <ExternalBlockCard
              key={`block-${entry.block.id}`}
              block={entry.block}
              style={position}
              slotPx={slotPx}
              onBlockClick={onBlockClick}
            />
          );
        })}
      </div>
    </div>
  );
}
