import { Fragment, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { PRESSABLE } from "@/components/shell-v2/pressable";
import { ignoreHeldEnter } from "@/hooks/use-confirmed-submit";
import { cn } from "@/lib/utils";
import type { Layers } from "./body";
import type { Density } from "./density";

/** The sidebar's 予約を追加: a raised pill, as DESIGN.md §3 keeps shadows for the create button. */
export function CreateReservationButton({ onCreate, disabled = false, describedBy }: Readonly<{
  onCreate: (from: HTMLElement) => void; disabled?: boolean; describedBy?: string;
}>) {
  return (
    <div className="px-3 pb-2">
      <button
        type="button"
        disabled={disabled}
        aria-describedby={describedBy}
        onKeyDown={ignoreHeldEnter}
        onClick={(event) => onCreate(event.currentTarget)}
        className={cn(
          "inline-flex min-h-14 items-center gap-3 rounded-full bg-cal-surface pl-4 pr-6 text-sm font-medium text-cal-text shadow-md ring-1 ring-cal-grid hover:bg-cal-detail",
          PRESSABLE,
        )}
      >
        <Plus className="size-6 text-cal-primary" aria-hidden="true" />
        予約を追加
      </button>
    </div>
  );
}

// The swatches are the blocks' own fills, so each row names what it shows by
// color as well as by its words (DESIGN.md §3).
const LAYER_ROWS = [
  { key: "pending", label: "承認待ち", swatch: "border border-cal-outline bg-cal-pending" },
  { key: "google", label: "Googleカレンダーの予定", swatch: "bg-cal-external" },
] as const;

/** One of the sidebar's titled groups below its page links. */
function SidebarGroup({ legend, children }: Readonly<{ legend: string; children: ReactNode }>) {
  return (
    // The top border is on a wrapper: on the fieldset it would run through the legend.
    <div className="border-t border-cal-grid px-3 pb-3 pt-2">
      {/* min-w-0: a fieldset is otherwise never narrower than its content, and with
          large text that would push the drawer sideways. */}
      <fieldset className="min-w-0">
        <legend className="px-4 pb-1 pt-2 text-xs font-medium text-cal-text-secondary">{legend}</legend>
        {children}
      </fieldset>
    </div>
  );
}

/** 表示する予定: shows or hides pending bookings and Google's blocks on the calendar. */
export function CalendarLayers({ layers, onChange }: Readonly<{ layers: Layers; onChange: (next: Layers) => void }>) {
  return (
    <SidebarGroup legend="表示する予定">
      {LAYER_ROWS.map((row) => (
        <label key={row.key} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-full px-4 text-sm hover:bg-cal-text/8">
          <input
            type="checkbox"
            className="size-4 shrink-0 accent-cal-primary"
            checked={layers[row.key]}
            onChange={(event) => onChange({ ...layers, [row.key]: event.target.checked })}
          />
          <span aria-hidden="true" className={cn("size-3 shrink-0 rounded-sm", row.swatch)} />
          {/* wrap-anywhere: with very large text, "Google" too breaks within the drawer. */}
          <span className="min-w-0 wrap-anywhere">{row.label}</span>
        </label>
      ))}
    </SidebarGroup>
  );
}

const DENSITY_ROWS = [
  { value: "compact", label: "詰める" },
  { value: "wide", label: "広く" },
] as const satisfies ReadonlyArray<{ value: Density; label: string }>;

/**
 * 表示の詰まり: the time axis' height, per device (T014c). Radio buttons, so a choice is the
 * group's one value and the arrow keys move it; not one of the letter keys.
 */
export function CalendarDensity({ density, onChange }: Readonly<{ density: Density; onChange: (next: Density) => void }>) {
  return (
    <SidebarGroup legend="表示の詰まり">
      {DENSITY_ROWS.map((row) => (
        <label key={row.value} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-full px-4 text-sm hover:bg-cal-text/8">
          <input
            type="radio"
            name="calendar-density"
            className="size-4 shrink-0 accent-cal-primary"
            checked={density === row.value}
            onChange={() => onChange(row.value)}
          />
          <span className="min-w-0 wrap-anywhere">{row.label}</span>
        </label>
      ))}
    </SidebarGroup>
  );
}

// What each key does, as the bar's buttons and 予約を追加 do (INT-12-16〜20).
const LETTER_ROWS = [
  { key: "T", label: "今日" },
  { key: "D", label: "日表示" },
  { key: "W", label: "週表示" },
  { key: "M", label: "月表示" },
  { key: "C", label: "予約を追加" },
  { key: "/", label: "予約を探す" },
] as const;

// An outline, not a fill: the docked sidebar's fill runs from the surface to the detail color.
const KEY_CAP = "rounded-md px-1.5 py-0.5 font-mono text-xs ring-1 ring-inset ring-cal-grid";

/**
 * キーボードショートカット: the letter keys' switch, off until turned on on this device
 * (INT-12-09), and the keys working now with what they do (INT-12-15). Esc works either way.
 */
export function CalendarLetterKeys({ on, onChange }: Readonly<{ on: boolean; onChange: (on: boolean) => void }>) {
  const rows = [...(on ? LETTER_ROWS : []), { key: "Esc", label: "閉じる・取り消し・選択の解除（オフでも使えます）" }];
  return (
    <SidebarGroup legend="キーボードショートカット">
      <label className="flex min-h-11 cursor-pointer items-center gap-3 rounded-full px-4 text-sm hover:bg-cal-text/8">
        <input
          type="checkbox"
          className="size-4 shrink-0 accent-cal-primary"
          checked={on}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span className="min-w-0 wrap-anywhere">文字キーで操作する</span>
      </label>
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1.5 px-4 pt-1 text-xs text-cal-text-secondary">
        {rows.map((row) => (
          <Fragment key={row.key}>
            <dt><kbd className={KEY_CAP}>{row.key}</kbd></dt>
            <dd className="min-w-0 wrap-anywhere">{row.label}</dd>
          </Fragment>
        ))}
      </dl>
    </SidebarGroup>
  );
}
