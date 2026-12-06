import { cn } from "@/lib/utils";
import {
  MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES,
  MAX_SERVICE_SELECTIONS,
  canAddService,
  type SelectableService,
} from "@/lib/service-selection";

/** `inactive`: a service still attached to a reservation that is no longer offered (spec 011). */
export type ServiceChoice = SelectableService & { name: string; inactive?: boolean };

export function ServicePicker({
  storeId,
  services,
  selectedIds,
  totalMinutes,
  overLimit,
  unavailableNotice,
  onToggle,
  idPrefix = "rcp-service",
}: Readonly<{
  storeId: string;
  services: ServiceChoice[];
  selectedIds: string[];
  totalMinutes: number;
  overLimit: boolean;
  unavailableNotice: string | null;
  onToggle: (id: string) => void;
  idPrefix?: string;
}>) {
  const limitHintVisible = !overLimit && services.some(
    (service) => !selectedIds.includes(service.id) && !canAddService(service, selectedIds, services),
  );
  const hintIds = [
    selectedIds.length > 0 ? `${idPrefix}-summary` : null,
    limitHintVisible ? `${idPrefix}-limit-hint` : null,
    overLimit ? `${idPrefix}-over-limit` : null,
    unavailableNotice ? `${idPrefix}-unavailable` : null,
  ].filter(Boolean).join(" ") || undefined;
  return (
    <fieldset className="space-y-1" aria-describedby={hintIds}>
      <legend className="text-xs font-medium text-muted-foreground">メニュー（複数選択可）</legend>
      {services.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {storeId ? "選択できるメニューがありません" : "店舗を選択してください"}
        </p>
      ) : (
        <div className="max-h-48 space-y-0.5 overflow-y-auto rounded-md border p-2">
          {services.map((service) => {
            const checked = selectedIds.includes(service.id);
            const disabled = !checked && (service.inactive === true || !canAddService(service, selectedIds, services));
            return (
              <label
                key={service.id}
                className={cn(
                  "flex min-h-11 cursor-pointer items-center gap-2 rounded px-1 py-1 text-sm hover:bg-accent",
                  disabled && "cursor-not-allowed opacity-50",
                )}
              >
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-primary"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onToggle(service.id)}
                />
                <span>{service.name} ({service.durationMinutes}分)</span>
                {service.inactive && (
                  <span className="text-xs text-muted-foreground">使われていないメニューです。外すと選び直せません</span>
                )}
              </label>
            );
          })}
        </div>
      )}
      {selectedIds.length > 0 && (
        <p id={`${idPrefix}-summary`} className="text-xs text-muted-foreground">
          選択中 {selectedIds.length}件・施術 合計{totalMinutes}分
        </p>
      )}
      {limitHintVisible && (
        <p id={`${idPrefix}-limit-hint`} className="text-xs text-muted-foreground">
          メニューは最大{MAX_SERVICE_SELECTIONS}件・施術時間の合計{MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分まで選択できます
        </p>
      )}
      {overLimit && (
        <p id={`${idPrefix}-over-limit`} className="text-xs text-destructive" role="alert">
          メニューは最大{MAX_SERVICE_SELECTIONS}件・施術時間の合計{MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分以内になるように選択を減らしてください
        </p>
      )}
      {unavailableNotice && (
        <p id={`${idPrefix}-unavailable`} className="text-xs text-muted-foreground" role="status">{unavailableNotice}</p>
      )}
    </fieldset>
  );
}
