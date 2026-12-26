import { useEffect, useState } from "react";
import {
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { PendingDialog } from "@/components/ui/pending-dialog";
import { SettingsLoadError } from "@/components/settings/settings-tab-status";
import { Button } from "@/components/ui/button";
import { ServicePicker, type ServiceChoice } from "@/components/schedule/service-picker";
import { ignoreHeldEnter } from "@/hooks/use-confirmed-submit";
import { useSettings } from "@/hooks/use-settings";
import type { MenuChangeSnapshot } from "@/hooks/use-reservation-menu-change";
import { canAddService, isOverSelectionLimit, totalServiceDuration } from "@/lib/service-selection";
import { formatTime } from "@/lib/timeline";

export type MenuDialogTarget = {
  id: string;
  storeId: string;
  serviceId: string;
  serviceIds?: string[];
  version: number;
  startAt: string;
  endAt: string;
};

// What the dialog needs of the hook: the screen maps the hook's state onto this (contract §5).
export type MenuDialogChange = {
  phase: "idle" | "previewing" | "confirming" | "committing";
  preview: (serviceIds: string[]) => void;
  commit: () => void;
  confirmation?: { before: MenuChangeSnapshot; after: MenuChangeSnapshot };
  // A refusal (error) stays here on the picker; a notice that is not an error, or that `ends` it, closes the dialog.
  notice?: { text: string; error?: boolean; ends?: boolean };
};

export function ReservationMenuDialog({
  open,
  reservation,
  change,
  onClose,
}: Readonly<{
  open: boolean;
  reservation: MenuDialogTarget;
  change: MenuDialogChange;
  onClose: () => void;
}>) {
  // A notice left from an earlier visit is not this dialog's to show; kept here so a form made anew does not take it for its own.
  const [openingNotice] = useState(change.notice);
  return (
    // Escape and outside clicks are held back only while the save is in flight, so the key is not lost.
    // Focus comes back through the detail, which waits for the booking to be read again.
    <PendingDialog
      open={open}
      pending={change.phase === "committing"}
      onClose={onClose}
      className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
    >
      {/* A new booking, or the same one read again, starts from its own menus. */}
      <MenuForm key={`${reservation.id}:${reservation.version}`} reservation={reservation} change={change} openingNotice={openingNotice} onClose={onClose} />
    </PendingDialog>
  );
}

function MenuForm({
  reservation,
  change,
  openingNotice,
  onClose,
}: Readonly<{ reservation: MenuDialogTarget; change: MenuDialogChange; openingNotice: MenuDialogChange["notice"]; onClose: () => void }>) {
  const { data, isError, isFetching, refetch } = useSettings();
  const settings = data?.settings;
  const [chosenIds, setChosenIds] = useState<string[]>(
    () => reservation.serviceIds ?? [reservation.serviceId],
  );
  const attached = new Set(reservation.serviceIds ?? [reservation.serviceId]);
  const services: ServiceChoice[] = (settings?.services ?? [])
    .filter((s) => s.storeId === reservation.storeId && (s.active || attached.has(s.id)))
    .map((s) => ({ id: s.id, name: s.name, durationMinutes: s.durationMinutes, inactive: !s.active, mensMenu: s.mensMenu }));
  const missingAttached = Boolean(settings && [...attached].some((id) => !services.some((s) => s.id === id)));
  useEffect(() => {
    // A fresh read (cancelling one in flight): a read started before the menu was attached would miss it again.
    if (missingAttached) void refetch();
  }, [missingAttached, refetch]);

  // A menu switched off since it was chosen has left the list: it is neither shown nor sent. Until the settings are read, nothing is dropped.
  const inList = (ids: string[]) => (settings ? ids.filter((id) => services.some((s) => s.id === id)) : ids);
  const selectedIds = inList(chosenIds);
  const hasGoogle = Boolean(settings?.stores.find((s) => s.id === reservation.storeId)?.googleCalendarId);

  const overLimit = isOverSelectionLimit(selectedIds, services);
  const toggle = (id: string) =>
    setChosenIds((raw) => {
      const prev = inList(raw);
      if (prev.includes(id)) return prev.filter((v) => v !== id);
      const service = services.find((s) => s.id === id);
      // An attached menu that is off, once taken off, cannot be chosen again (its label says so).
      return service && !service.inactive && canAddService(service, prev, services) ? [...prev, id] : prev;
    });

  const { phase, confirmation, notice } = change;
  const fresh = notice !== undefined && notice !== openingNotice ? notice : undefined;
  const ended = fresh !== undefined && (!fresh.error || fresh.ends === true);
  useEffect(() => {
    if (ended) onClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fires once per notice; onClose is a new function each render
  }, [fresh]);
  const confirming = confirmation !== undefined && (phase === "confirming" || phase === "committing");
  const busy = phase === "previewing" || phase === "committing";

  return (
    <>
      <DialogHeader>
        <DialogTitle>メニューを変更</DialogTitle>
        <DialogDescription>
          開始時刻（{formatTime(reservation.startAt)}）はそのままに、メニューだけを変更します。
        </DialogDescription>
      </DialogHeader>

      {/* Without the settings the picker is empty and the choice would be the booking's own menus sent unseen. */}
      {!settings ? (
        isError
          ? <SettingsLoadError onRetry={() => { void refetch(); }} />
          : <p role="status" className="text-sm text-muted-foreground">メニューを読み込み中です。</p>
      ) : confirming ? (
        <div className="space-y-3">
          <ConfirmationTable before={confirmation.before} after={confirmation.after} />
          {hasGoogle && <p className="text-sm text-muted-foreground">Googleカレンダーへ反映されます</p>}
          <p className="text-sm text-muted-foreground">お客様へは通知されません</p>
        </div>
      ) : missingAttached ? (
        isFetching ? (
          <p role="status" className="text-sm text-muted-foreground">メニューを読み込み中です。</p>
        ) : (
          <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">予約に含まれるメニューを読み込めませんでした。</p>
            <Button variant="outline" onClick={() => { void refetch(); }}>再読み込み</Button>
          </div>
        )
      ) : (
        <ServicePicker
          grouped
          storeId={reservation.storeId}
          services={services}
          selectedIds={selectedIds}
          totalMinutes={totalServiceDuration(selectedIds, services)}
          overLimit={overLimit}
          unavailableNotice={null}
          onToggle={toggle}
          idPrefix="rmd-service"
        />
      )}

      {fresh?.error && !fresh.ends && <p role="alert" className="text-sm text-destructive">{fresh.text}</p>}

      <DialogFooter>
        <Button variant="outline" onClick={onClose} disabled={phase === "committing"}>
          キャンセル
        </Button>
        {/* One element across both steps, so keyboard focus stays on it when the preview arrives. */}
        <Button
          onKeyDown={ignoreHeldEnter}
          onClick={confirming ? change.commit : () => change.preview(selectedIds)}
          disabled={busy || !settings || (missingAttached && !confirming) || (!confirming && (overLimit || selectedIds.length === 0))}
        >
          {phase === "committing" ? "変更中..." : confirming ? "変更する" : "確認"}
        </Button>
      </DialogFooter>
    </>
  );
}

function ConfirmationTable({ before, after }: Readonly<{ before: MenuChangeSnapshot; after: MenuChangeSnapshot }>) {
  const names = (snapshot: MenuChangeSnapshot) => snapshot.services.map((s) => s.name).join("、");
  const rows: [string, string, string][] = [
    ["メニュー", names(before), names(after)],
    ["施術時間", `${before.treatmentMinutes}分`, `${after.treatmentMinutes}分`],
    ["予約の長さ", `${before.occupancyMinutes}分`, `${after.occupancyMinutes}分`],
    ["枠の解放", formatTime(before.endAt), formatTime(after.endAt)],
  ];
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="text-left text-xs text-muted-foreground">
          <th scope="col" className="py-1 pr-2 font-medium whitespace-nowrap">項目</th>
          <th scope="col" className="py-1 pr-2 font-medium whitespace-nowrap">変更前</th>
          <th scope="col" className="py-1 font-medium whitespace-nowrap">変更後</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([label, from, to]) => (
          <tr key={label} className="border-t align-top">
            <th scope="row" className="py-1 pr-2 text-left font-medium text-muted-foreground whitespace-nowrap">{label}</th>
            <td className="py-1 pr-2">{from}</td>
            <td className="py-1">{to}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
