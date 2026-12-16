import { useRef } from "react";
import { Link } from "react-router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { SEARCH_DAYS_AHEAD, SEARCH_DAYS_BACK, useCalendarReservationSearch } from "@/hooks/use-reservation-search";
import { displayServiceName } from "@/lib/service-pricing";
import { formatDateTime, isScheduleVisibleReservationStatus, statusLabel } from "@/lib/timeline";
import type { ReservationSearchItem } from "@/types/api";

// Opaque rows, no color alone: the status is a word (DESIGN.md §3).
const ROW = "flex min-h-11 w-full flex-col items-start gap-0.5 rounded-md px-3 py-2 text-left text-sm hover:bg-cal-text/8 focus-visible:outline-2 focus-visible:outline-cal-primary";

function Results({
  term,
  storeId,
  showStore,
  onSelect,
}: Readonly<{ term: string; storeId: string | null; showStore: boolean; onSelect: (reservation: ReservationSearchItem) => void }>) {
  const [debounced] = useDebouncedValue(term);
  const query = useCalendarReservationSearch(debounced, storeId);
  if (term.trim() === "") return null;
  // Typed on from the term the rows belong to, or still on its way: say so, show no old rows.
  if (term.trim() !== debounced || query.isPending) return <p role="status" className="px-3 py-2 text-sm">検索中…</p>;
  if (query.isError) {
    return (
      <div role="alert" className="space-y-2 px-3 py-2 text-sm">
        <p>検索できませんでした。通信を確かめて、もう一度お試しください。</p>
        <Button size="sm" variant="outline" onClick={() => void query.refetch()}>再試行</Button>
      </div>
    );
  }
  const { reservations, truncated } = query.data;
  if (reservations.length === 0) return <p role="status" className="px-3 py-2 text-sm">
        見つかりません（検索範囲: 過去{SEARCH_DAYS_BACK}日〜今後{SEARCH_DAYS_AHEAD}日）。それ以外の日付は予約管理で探せます。
      </p>;
  return (
    <>
      <ul className="space-y-0.5">
        {reservations.map((reservation) => (
          <li key={reservation.id}>
            <button type="button" onClick={() => onSelect(reservation)} className={ROW}>
              <span className="font-medium wrap-anywhere">{reservation.customerDisplayName}</span>
              {reservation.serviceName && <span className="wrap-anywhere">{displayServiceName(reservation.serviceName)}</span>}
              <span>
                {formatDateTime(reservation.startAt)}
                {showStore && `・${reservation.storeName}`}・{statusLabel(reservation.status)}
              </span>
              {!isScheduleVisibleReservationStatus(reservation.status) && (
                <span className="text-xs text-cal-text-secondary">予定表には出ません（詳細は開けます）</span>
              )}
            </button>
          </li>
        ))}
      </ul>
      {truncated && <p className="px-3 py-2 text-sm">表示しきれない分があります。予約管理で条件を絞り込んでください。</p>}
    </>
  );
}

/**
 * 予約を探す (spec 008 T014b, UX-09): name, kana or phone number, inside the calendar. A pick
 * goes to the page, which moves to that day and opens the detail. The term is the page's, so it
 * is still there at the next opening.
 */
export function ReservationSearchSheet({
  open,
  onOpenChange,
  term,
  onTermChange,
  storeId,
  showStore,
  staff,
  onSelect,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  term: string;
  onTermChange: (term: string) => void;
  storeId: string | null;
  showStore: boolean;
  // A staff member's phone search is exact: the server answers only a whole number.
  staff: boolean;
  onSelect: (reservation: ReservationSearchItem) => void;
}>) {
  const fieldRef = useRef<HTMLInputElement>(null);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="w-full sm:max-w-md"
        aria-describedby="calendar-search-hint"
        // INT-12-11: the Escape that ends an IME conversion is the field's, not the sheet's
        // close (keyCode 229 when the conversion ended just before that keydown; MDN).
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          fieldRef.current?.focus();
        }}
      >
        <SheetTitle>予約を探す</SheetTitle>
        <p id="calendar-search-hint" className="mt-1 text-sm">
          名前・カナ・電話番号で探します{staff && "（電話番号は全桁で入力してください）"}。
        </p>
        <Input
          ref={fieldRef}
          type="search"
          autoComplete="off"
          enterKeyHint="search"
          aria-label="名前・カナ・電話番号"
          className="mt-3"
          value={term}
          onChange={(event) => onTermChange(event.target.value)}
        />
        <div className="mt-3">
          <Results term={term} storeId={storeId} showStore={showStore} onSelect={onSelect} />
        </div>
        <p className="mt-4 border-t border-cal-grid pt-3 text-sm">
          細かい条件や CSV は <Link to="/reservations" className="underline underline-offset-2">予約管理</Link> で使えます。
        </p>
      </SheetContent>
    </Sheet>
  );
}
