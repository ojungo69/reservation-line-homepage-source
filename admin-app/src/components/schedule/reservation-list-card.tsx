import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { V2_CAUTION_BADGE, V2_TEXT, v2StatusBadge, type ReservationLook } from "./reservation-look";
import { displayServiceName } from "@/lib/service-pricing";
import { addDays, formatDateDisplay, formatJstDate, formatTime, statusColor, statusLabel, treatmentEndAt } from "@/lib/timeline";
import type { Reservation } from "@/types/api";

type ReservationListCardProps = {
  reservation: Pick<Reservation, "id" | "status" | "startAt" | "endAt" | "customerDisplayName" | "serviceName" | "storeName" | "cancellationFeeUnpaidAt">;
  onDetails: (id: string) => void;
  onCustomerClick?: () => void;
  actions?: ReactNode;
  showDate?: boolean;
  showStoreName?: boolean;
  // Only the new calendar passes it (spec 008 T015a).
  look?: ReservationLook;
};

export function ReservationListCard({ reservation, onDetails, onCustomerClick, actions, showDate = false, showStoreName = true, look }: Readonly<ReservationListCardProps>) {
  const v2 = look === "calendar-v2";
  const start = new Date(reservation.startAt);
  const treatmentEnd = treatmentEndAt(reservation);
  const end = new Date(treatmentEnd);
  const endDay = formatJstDate(end);
  let endDate = "";
  if (endDay !== formatJstDate(start)) {
    endDate = endDay === formatJstDate(addDays(start, 1)) ? "翌日 " : `${formatDateDisplay(end)} `;
  }

  return (
    <article
      data-reservation-status={reservation.status}
      data-look={look}
      className={v2 ? cn("min-w-0 space-y-2 rounded-[24px] border border-cal-grid p-4", V2_TEXT) : "min-w-0 space-y-2 rounded-md border p-3"}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium tabular-nums">
            {showDate && <>{formatDateDisplay(start)} </>}
            {formatTime(reservation.startAt)}–{endDate}{formatTime(treatmentEnd)}
          </p>
          {onCustomerClick ? (
            <button
              type="button"
              className={cn("inline-flex min-h-11 max-w-full items-center break-all text-left text-sm underline-offset-2 hover:underline", v2 && "font-semibold")}
              aria-label={`${reservation.customerDisplayName}の顧客情報を開く`}
              onClick={onCustomerClick}
            >
              {reservation.customerDisplayName}
            </button>
          ) : (
            <p className={cn("break-all text-sm", v2 && "font-semibold")}>{reservation.customerDisplayName}</p>
          )}
          <p className="break-all text-xs text-muted-foreground">{displayServiceName(reservation.serviceName)}</p>
          {showStoreName && <p className="break-all text-xs text-muted-foreground">{reservation.storeName}</p>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Badge className={v2 ? v2StatusBadge(reservation.status) : statusColor(reservation.status)} variant="outline">{statusLabel(reservation.status)}</Badge>
          {reservation.cancellationFeeUnpaidAt && (v2
            ? <Badge className={V2_CAUTION_BADGE} variant="outline">キャンセル料未納</Badge>
            : <Badge variant="destructive">キャンセル料未納</Badge>)}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" variant="outline" onClick={() => onDetails(reservation.id)}>詳細</Button>
        {actions}
      </div>
    </article>
  );
}
