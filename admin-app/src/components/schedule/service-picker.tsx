import { categoryOfName, groupMenus, nameWithoutCategory } from "@/lib/service-pricing";
import { cn } from "@/lib/utils";
import {
  MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES,
  MAX_SERVICE_SELECTIONS,
  canAddService,
  type SelectableService,
} from "@/lib/service-selection";

/** `inactive`: a service still attached to a reservation that is no longer offered (spec 011). */
export type ServiceChoice = SelectableService & { name: string; inactive?: boolean; mensMenu?: boolean };

export function ServicePicker({
  storeId,
  services,
  selectedIds,
  totalMinutes,
  overLimit,
  unavailableNotice,
  onToggle,
  idPrefix = "rcp-service",
  grouped,
}: Readonly<{
  storeId: string;
  services: ServiceChoice[];
  selectedIds: string[];
  totalMinutes: number;
  overLimit: boolean;
  unavailableNotice: string | null;
  onToggle: (id: string) => void;
  idPrefix?: string;
  grouped?: boolean;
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
  const groups = grouped ? groupMenus(services) : [];

  function renderItem(service: ServiceChoice, name = service.name, prefix?: string) {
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
        <span className={cn(grouped && "min-w-0 wrap-anywhere")}>{prefix && <span className="sr-only">{prefix}｜</span>}{name} ({service.durationMinutes}分)</span>
        {service.inactive && (
          <span className="text-xs text-muted-foreground">使われていないメニューです。外すと選び直せません</span>
        )}
      </label>
    );
  }

  function renderNamedItems(group: string, items: ServiceChoice[]) {
    // The screen and the accessible name collapse inner spaces, so the collision checks do too.
    const shown = (name: string) => name.replace(/\s+/g, " ");
    const collides = (names: string[]) => {
      const counts = new Map<string, number>();
      for (const name of names) counts.set(shown(name), (counts.get(shown(name)) ?? 0) + 1);
      return names.map((name) => (counts.get(shown(name)) ?? 0) > 1);
    };
    const names = items.map((service) => nameWithoutCategory(service.name));
    const full = collides(names);
    // A full name brought back can equal another item's shortened name: then the whole group shows full names.
    const allFull = collides(items.map((service, index) => (full[index] ? service.name : names[index]))).some(Boolean);
    if (allFull) {
      // A men's menu whose full name lacks the group gets it in the read name, unless that read name equals another's.
      const prefixes = items.map((service, index) => (full[index] || categoryOfName(service.name) === group ? undefined : group));
      const clash = collides(items.map((service, index) => (prefixes[index] ? `${group}｜${service.name}` : service.name)));
      return items.map((service, index) => renderItem(service, service.name, clash[index] ? undefined : prefixes[index]));
    }
    return items.map((service, index) => {
      if (full[index]) return renderItem(service);
      const name = names[index];
      const prefix = name !== service.name || service.mensMenu ? group : undefined;
      return renderItem(service, name, prefix);
    });
  }

  return (
    <fieldset className="space-y-1" aria-describedby={hintIds}>
      <legend className="text-xs font-medium text-muted-foreground">メニュー（複数選択可）</legend>
      {services.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {storeId ? "選択できるメニューがありません" : "店舗を選択してください"}
        </p>
      ) : (
        <div className={cn(
          grouped ? "max-h-[60dvh]" : "max-h-48",
          "space-y-0.5 overflow-y-auto rounded-md border p-2",
        )}>
          {groups.length > 1
            ? groups.map(({ group, items }, index) => {
                const groupId = `${idPrefix}-group-${index}`;
                return (
                  <div key={group} role="group" aria-labelledby={groupId}>
                    <p id={groupId} className="pt-2 pb-1 text-xs font-medium text-muted-foreground wrap-anywhere">{group}</p>
                    {group === "その他" ? items.map((service) => renderItem(service)) : renderNamedItems(group, items)}
                  </div>
                );
              })
            : services.map((service) => renderItem(service))}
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
