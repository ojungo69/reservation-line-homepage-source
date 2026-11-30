import { useFieldGoneFocus } from "@/hooks/use-field-gone-focus";
import { useState, useMemo, useEffect, useRef, type RefObject } from "react";
import { Field } from "@/components/ui/field";
import { CustomerSearchHints } from "@/components/customers/customer-search-hints";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { badgeVariants } from "@/components/ui/badge-variants";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  PendingConfirmDialog,
} from "@/components/ui/pending-confirm-dialog";
import { useCreateReservation, useAvailableSlots } from "@/hooks/use-reservations";
import { useSettings } from "@/hooks/use-settings";
import { useCustomerPhoneMatch, useCustomerSearch } from "@/hooks/use-customers";
import { useAuth } from "@/hooks/use-auth";
import { ApiError } from "@/lib/api-client";
import { formatDateTime, formatJstDate, formatTime } from "@/lib/timeline";
import { CLEANING_MINUTES } from "@/components/calendar-v2/geometry";
import { gridTime } from "@/components/calendar-v2/labels";
import { isShortPhoneQuery, needsFullPhoneHint } from "@/lib/customer-search-hints";
import { buildCustomerPart, type CreateMode } from "@/lib/reservation-create-mode";
import {
  createReservationPayloadSignature,
  resolveReservationCreateKey,
  type ReservationCreateKeyState,
  type ReservationCreatePayloadWithoutKey,
} from "@/lib/reservation-create-idempotency";
import { cn } from "@/lib/utils";
import { displayServiceName } from "@/lib/service-pricing";
import { DEFAULT_CREATE_ORIGIN, RESERVATION_ORIGIN_OPTIONS } from "@/lib/reservation-origin";
import {
  NO_RESOURCE_CREATE_NOTICE,
  resolveCreateTarget,
  type StoreResources,
} from "@/lib/store-resources";
import {
  MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES,
  MAX_SERVICE_SELECTIONS,
  buildServiceSelectionPayload,
  canAddService,
  isOverSelectionLimit,
  nextTimeAfterServiceChange,
  splitRebookServiceIds,
  totalServiceDuration,
  type SelectableService,
} from "@/lib/service-selection";
import type { AvailableSlot, AvailableSlotsResponse, CustomerSearchItem, CreateReservationPayload, CreateReservationOrigin, Resource } from "@/types/api";

type ReservationCreatePanelProps = {
  open: boolean;
  onClose: () => void;
  defaultStoreId: string | null;
  defaultResourceId: string | null;
  defaultDate: Date;
  defaultMinutes: number | null;
  preferredEndMinute?: number;
  defaultServiceIds?: string[] | null;
  defaultCustomer?: {
    id?: string | null;
    displayName: string;
    displayNameKana?: string | null;
    phone?: string | null;
  } | null;
};

type SelectedCustomer = {
  id: string;
  displayName: string;
  displayNameKana: string | null;
  phoneNormalized: string | null;
};

type ServiceChoice = SelectableService & { name: string };

// Candidate list shows only the last 4 digits; selecting a customer books against
// their customerId, so the raw phone never needs to enter the form.
const maskPhone = (phone: string | null): string =>
  phone && phone.length >= 4 ? `***${phone.slice(-4)}` : "電話なし";

// 空き枠フィールドの表示分岐（取得中/取得失敗/0件/一覧）をネスト三項演算子から関数化。
function renderSlotsField({
  fetching,
  failed,
  slotsByResource,
  resourceId,
  showResourceNames,
  time,
  onSlotClick,
}: {
  fetching: boolean;
  failed: boolean;
  slotsByResource: Map<string, { name: string; slots: AvailableSlot[] }>;
  resourceId: string;
  showResourceNames: boolean;
  time: string;
  onSlotClick: (slot: { resourceId: string; startAt: string }) => void;
}) {
  if (fetching) {
    return (
      <div className="space-y-2">
        <Skeleton className="h-6 w-full" />
        <Skeleton className="h-6 w-3/4" />
      </div>
    );
  }
  if (failed) {
    return (
      <p className="text-sm text-destructive" role="alert">
        空き枠を取得できませんでした。時間をおいて再度お試しください。
      </p>
    );
  }
  if (slotsByResource.size === 0) {
    return <p className="text-sm text-muted-foreground">空き枠なし</p>;
  }
  return (
    <div className="space-y-3">
      {Array.from(slotsByResource.entries()).map(([resId, { name, slots }]) => (
        <div key={resId} className="space-y-1">
          {showResourceNames && <p className="text-xs font-medium text-muted-foreground">{name}</p>}
          <div className="flex flex-wrap gap-1">
            {slots.map((slot) => {
              const selected = resourceId === slot.resourceId &&
                time === formatTime(slot.startAt);
              return (
                <button
                  key={`${slot.resourceId}-${slot.startAt}`}
                  type="button"
                  className={cn(
                    badgeVariants({ variant: selected ? "default" : "outline" }),
                    "min-h-11 min-w-11 cursor-pointer justify-center text-xs",
                  )}
                  aria-pressed={selected}
                  onClick={() => onSlotClick(slot)}
                >
                  {formatTime(slot.startAt)}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

// 既存顧客検索結果の表示分岐（検索中/取得失敗/0件/一覧）をネスト三項演算子から関数化。
// 検索失敗を「該当なし」と同じ文言にすると、既存顧客がいるのに新規として作り直され
// 顧客が重複する。空き枠取得と同じ形で失敗と 0 件を区別する (cubic P2)。
function renderCustomerResults({
  loading,
  error,
  results,
  showFullPhoneHint,
  truncated,
  onSelect,
}: {
  loading: boolean;
  error: boolean;
  results: CustomerSearchItem[];
  showFullPhoneHint: boolean;
  truncated: boolean;
  onSelect: (c: CustomerSearchItem) => void;
}) {
  if (loading) {
    return <p className="px-3 py-2 text-xs text-muted-foreground">検索中...</p>;
  }
  if (error) {
    return (
      <p className="px-3 py-2 text-xs text-destructive" role="alert">
        顧客を検索できませんでした。時間をおいて再度お試しください。
      </p>
    );
  }
  if (results.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-muted-foreground">
        <p>該当する顧客がいません。</p>
        <CustomerSearchHints showFullPhoneHint={showFullPhoneHint} />
      </div>
    );
  }
  return (
    <>
    <ul aria-label="顧客候補">
      {results.map((c) => (
        <li key={c.id}>
          <button
            type="button"
            className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left hover:bg-accent"
            onClick={() => onSelect(c)}
          >
            <span className="text-sm font-medium">{c.displayName}</span>
            <span className="text-xs text-muted-foreground">
              {[c.displayNameKana, maskPhone(c.phoneNormalized)].filter(Boolean).join(" / ")}
            </span>
          </button>
        </li>
      ))}
    </ul>
    <CustomerSearchHints truncated={truncated} className="px-3 py-2 text-xs text-muted-foreground" />
    </>
  );
}

function ServiceSelectionFieldset({
  storeId,
  services,
  selectedIds,
  totalMinutes,
  overLimit,
  unavailableNotice,
  onToggle,
}: Readonly<{
  storeId: string;
  services: ServiceChoice[];
  selectedIds: string[];
  totalMinutes: number;
  overLimit: boolean;
  unavailableNotice: string | null;
  onToggle: (id: string) => void;
}>) {
  const limitHintVisible = !overLimit && services.some(
    (service) => !selectedIds.includes(service.id) && !canAddService(service, selectedIds, services),
  );
  const hintIds = [
    selectedIds.length > 0 ? "rcp-service-summary" : null,
    limitHintVisible ? "rcp-service-limit-hint" : null,
    overLimit ? "rcp-service-over-limit" : null,
    unavailableNotice ? "rcp-service-unavailable" : null,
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
            const disabled = !checked && !canAddService(service, selectedIds, services);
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
              </label>
            );
          })}
        </div>
      )}
      {selectedIds.length > 0 && (
        <p id="rcp-service-summary" className="text-xs text-muted-foreground">
          選択中 {selectedIds.length}件・施術 合計{totalMinutes}分
        </p>
      )}
      {limitHintVisible && (
        <p id="rcp-service-limit-hint" className="text-xs text-muted-foreground">
          メニューは最大{MAX_SERVICE_SELECTIONS}件・施術時間の合計{MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分まで選択できます
        </p>
      )}
      {overLimit && (
        <p id="rcp-service-over-limit" className="text-xs text-destructive" role="alert">
          メニューは最大{MAX_SERVICE_SELECTIONS}件・施術時間の合計{MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分以内になるように選択を減らしてください
        </p>
      )}
      {unavailableNotice && (
        <p id="rcp-service-unavailable" className="text-xs text-muted-foreground" role="status">{unavailableNotice}</p>
      )}
    </fieldset>
  );
}

function CustomerFields({
  mode,
  isStaff,
  selectedCustomer,
  customerSearch,
  searchOpen,
  searchLoading,
  searchError,
  searchTruncated,
  customerResults,
  customerName,
  customerKana,
  customerPhone,
  onExistingMode,
  onNewMode,
  onCustomerSearchChange,
  onCustomerSelect,
  onCustomerClear,
  onCustomerNameChange,
  onCustomerKanaChange,
  onCustomerPhoneChange,
}: Readonly<{
  mode: CreateMode;
  isStaff: boolean;
  selectedCustomer: SelectedCustomer | null;
  customerSearch: string;
  searchOpen: boolean;
  searchLoading: boolean;
  searchError: boolean;
  searchTruncated: boolean;
  customerResults: CustomerSearchItem[];
  customerName: string;
  customerKana: string;
  customerPhone: string;
  onExistingMode: () => void;
  onNewMode: () => void;
  onCustomerSearchChange: (value: string) => void;
  onCustomerSelect: (customer: CustomerSearchItem) => void;
  onCustomerClear: () => void;
  onCustomerNameChange: (value: string) => void;
  onCustomerKanaChange: (value: string) => void;
  onCustomerPhoneChange: (value: string) => void;
}>) {
  return (
    <div className="space-y-3">
      <h4 className="text-sm font-medium text-muted-foreground">顧客情報</h4>

      <div className="flex gap-2" role="tablist" aria-label="顧客の指定方法">
        <Button
          type="button"
          variant={mode === "existing" ? "default" : "outline"}
          className="flex-1"
          role="tab"
          aria-selected={mode === "existing"}
          onClick={onExistingMode}
        >
          既存のお客様
        </Button>
        <Button
          type="button"
          variant={mode === "new" ? "default" : "outline"}
          className="flex-1"
          role="tab"
          aria-selected={mode === "new"}
          onClick={onNewMode}
        >
          新規のお客様
        </Button>
      </div>

      {mode === "existing" ? (
        <div className="space-y-2">
          {selectedCustomer ? (
            <div className="rounded-md border bg-accent/30 p-3">
              <p className="text-sm font-medium">{selectedCustomer.displayName} 様で予約</p>
              <p className="text-xs text-muted-foreground">
                {[selectedCustomer.displayNameKana, maskPhone(selectedCustomer.phoneNormalized)]
                  .filter(Boolean)
                  .join(" / ")}
              </p>
              <Button
                type="button"
                variant="ghost"
                className="mt-1 h-auto p-0 text-xs"
                onClick={onCustomerClear}
              >
                選び直す
              </Button>
            </div>
          ) : (
            <Field id="rcp-customer-search" label="既存顧客を検索">
              <div className="relative">
                <Input
                  id="rcp-customer-search"
                  type="search"
                  aria-describedby="rcp-customer-search-help"
                  aria-controls={searchOpen ? "rcp-customer-results" : undefined}
                  value={customerSearch}
                  onChange={(event) => onCustomerSearchChange(event.target.value)}
                  placeholder={isStaff ? "名前・カナ・電話番号（全桁）で検索" : "名前・カナ・電話で検索"}
                  autoComplete="off"
                />
                <p id="rcp-customer-search-help" className="sr-only">
                  名前は1文字から検索できます。Tabキーで候補へ移動して選択できます。
                </p>
                {searchOpen && (
                  <div
                    id="rcp-customer-results"
                    className="absolute z-20 mt-1 max-h-48 w-full overflow-auto rounded-md border bg-popover shadow-md"
                    aria-live="polite"
                  >
                    {isShortPhoneQuery(customerSearch) ? (
                      <CustomerSearchHints showShortPhoneHint showFullPhoneHint={isStaff} className="px-3 py-2 text-xs text-muted-foreground" />
                    ) : renderCustomerResults({
                      loading: searchLoading,
                      error: searchError,
                      results: customerResults,
                      showFullPhoneHint: needsFullPhoneHint(customerSearch, isStaff),
                      truncated: searchTruncated,
                      onSelect: onCustomerSelect,
                    })}
                  </div>
                )}
              </div>
            </Field>
          )}
        </div>
      ) : (
        <>
          <Field id="rcp-customer-name" label="氏名">
            <Input
              id="rcp-customer-name"
              value={customerName}
              onChange={(event) => onCustomerNameChange(event.target.value)}
              placeholder="山田 花子"
            />
          </Field>
          <Field id="rcp-customer-kana" label="カナ">
            <Input
              id="rcp-customer-kana"
              value={customerKana}
              onChange={(event) => onCustomerKanaChange(event.target.value)}
              placeholder="ヤマダ ハナコ"
            />
          </Field>
          <Field id="rcp-customer-phone" label="電話番号">
            <Input
              id="rcp-customer-phone"
              type="tel"
              value={customerPhone}
              onChange={(event) => onCustomerPhoneChange(event.target.value)}
              placeholder="090-1234-5678"
              aria-describedby="rcp-phone-hint"
            />
            <p id="rcp-phone-hint" className="text-xs text-muted-foreground">国内は01〜09で始まる10〜11桁、海外は+国番号（8〜15桁）</p>
          </Field>
        </>
      )}
    </div>
  );
}

type CustomerNotice = { text: string; matched: boolean };

function ReservationConfirmationDialog({
  open,
  pending,
  customerName,
  customerNotice,
  storeName,
  serviceNames,
  totalMinutes,
  resourceName,
  date,
  time,
  returnFocusRef,
  onClose,
  onConfirm,
}: Readonly<{
  open: boolean;
  pending: boolean;
  returnFocusRef: RefObject<HTMLElement | null>;
  customerName: string;
  customerNotice: CustomerNotice | null;
  storeName: string;
  serviceNames: string[];
  totalMinutes: number;
  resourceName: string | null;
  date: string;
  time: string;
  onClose: () => void;
  onConfirm: () => void;
}>) {
  const description = (
    <span className="space-y-1 text-sm text-foreground">
      <span className="block">
        <span className="text-muted-foreground">お客様：</span>
        {customerName} 様
      </span>
      {/* 照会の答えが開いた後に届いても読み上げられるよう、新規のお客様では空でも置く（specs/010）。 */}
      {customerNotice && (
        <output className={cn("block empty:sr-only", customerNotice.matched ? "font-medium" : "text-muted-foreground")}>
          {customerNotice.text}
        </output>
      )}
      <span className="block">
        <span className="text-muted-foreground">店舗：</span>
        {storeName}
      </span>
      <span className="block">
        <span className="text-muted-foreground">メニュー：</span>
        {serviceNames.join(" / ")}
        {serviceNames.length > 1 && (
          <span className="text-muted-foreground">（施術 合計{totalMinutes}分）</span>
        )}
      </span>
      {resourceName !== null && (
        <span className="block">
          <span className="text-muted-foreground">担当：</span>
          {resourceName}
        </span>
      )}
      <span className="block">
        <span className="text-muted-foreground">日時：</span>
        {date} {time}
      </span>
    </span>
  );
  return (
    <PendingConfirmDialog
      open={open}
      pending={pending}
      title="この内容で予約を作成しますか？"
      description={description}
      confirmLabel="この内容で予約"
      pendingLabel="作成中..."
      cancelLabel="戻る"
      returnFocusRef={returnFocusRef}
      onOpenChange={onClose}
      onConfirm={onConfirm}
    />
  );
}

type PhoneMatch = Pick<ReturnType<typeof useCustomerPhoneMatch>, "data" | "error" | "isError" | "isPending">;

const PHONE_MATCH_CHECKING = "同じ電話番号のお客様がいるか確認しています…";
const PHONE_MATCH_FAILED =
  "同じ電話番号のお客様がいるか確認できませんでした。登録済みの番号なら、そのお客様の予約になることがあります。";

// 照会中・失敗は一致を言わずに短く伝える。どちらでも確定はできる（照会は作成の条件ではない）。
function unconfirmedPhoneMatchText(phoneMatch: PhoneMatch): string {
  // 400 は作成自身が断る番号の答え。その番号では誰の予約にもならないので、失敗の行は出さない（作成が自分の誤りを伝える）。
  if (phoneMatch.isError) return phoneMatch.error instanceof ApiError && phoneMatch.error.status === 400 ? "" : PHONE_MATCH_FAILED;
  if (phoneMatch.isPending) return PHONE_MATCH_CHECKING;
  return "";
}

// 新規のお客様は、作成がどのお客様を使うかの照会の答え（specs/010）で名前と行を決める。
// 一致と言うのは、確かめた答えがあるときだけ。
function confirmationCustomer(
  mode: CreateMode,
  selectedCustomer: SelectedCustomer | null,
  customerName: string,
  phoneMatch: PhoneMatch,
): { name: string; notice: CustomerNotice | null } {
  if (mode === "existing") return { name: selectedCustomer?.displayName ?? "", notice: null };
  const existing = phoneMatch.data?.existingCustomer;
  if (existing) {
    return { name: existing.displayName, notice: { text: `同じ電話番号の${existing.displayName}様の予約になります`, matched: true } };
  }
  return { name: customerName.trim(), notice: { text: unconfirmedPhoneMatchText(phoneMatch), matched: false } };
}

function confirmationServiceNames(
  selectedServices: ServiceChoice[],
  selectedIds: string[],
): string[] {
  // 確認ダイアログはカテゴリ prefix を落とした表示名で出す（選択リスト自体は
  // カテゴリ分類が要るので生名のまま）。ID フォールバックはそのまま。
  return selectedServices.length > 0
    ? selectedServices.map((service) => displayServiceName(service.name))
    : selectedIds;
}

// 担当は、送る枠（保留中の payload）が今の唯一の枠と同じときだけ省く。名前は停止中の枠も含めて引く。
function confirmationResourceName(
  resources: StoreResources,
  sentResourceId: string | undefined,
  allResources: readonly Resource[],
): string | null {
  if (!sentResourceId) return null;
  if (resources.kind === "single" && resources.resourceId === sentResourceId) return null;
  return allResources.find((r) => r.id === sentResourceId)?.name ?? sentResourceId;
}

// フォームが送れる枠（枠が 1 つならその枠、2 つ以上なら稼働中の候補）の空きだけを一覧にする。
function sendableResourceIds(resources: StoreResources): string[] {
  if (resources.kind === "single") return [resources.resourceId];
  if (resources.kind === "multiple") return resources.resources.map((r) => r.id);
  return [];
}

function groupSlotsByResource(data: AvailableSlotsResponse | undefined, resourceIds: string[]) {
  const map = new Map<string, { name: string; slots: AvailableSlot[] }>();
  for (const slot of data?.ok ? data.slots : []) {
    if (!slot.available || !resourceIds.includes(slot.resourceId)) continue;
    const group = map.get(slot.resourceId) ?? { name: slot.resourceName, slots: [] };
    group.slots.push(slot);
    map.set(slot.resourceId, group);
  }
  return map;
}

function preferredRangeRelease(
  date: string, time: string, preferredEndMinute: number | undefined, durationMinutes: number | undefined,
) {
  const rangeStart = preferredEndMinute !== undefined && durationMinutes !== undefined
    ? Date.parse(`${date}T${time}:00+09:00`) : Number.NaN;
  if (durationMinutes === undefined || !Number.isFinite(rangeStart)) return null;
  return formatDateTime(new Date(rangeStart + (durationMinutes + CLEANING_MINUTES) * 60_000).toISOString());
}

export function ReservationCreatePanel({
  open,
  onClose,
  defaultStoreId,
  defaultResourceId,
  defaultDate,
  defaultMinutes,
  preferredEndMinute,
  defaultServiceIds,
  defaultCustomer,
}: Readonly<ReservationCreatePanelProps>) {
  const { isPrivileged } = useAuth();
  const { data: settingsData } = useSettings();
  const { mutate: create, isPending } = useCreateReservation();

  // 応答喪失後に同じ内容を再送するときだけ key を保ち、フォーム内容を変えた
  // 次の作成は別操作として新しい key にする。
  const idempotencyStateRef = useRef<ReservationCreateKeyState | null>(null);

  const settings = settingsData?.ok ? settingsData.settings : null;

  const [storeId, setStoreId] = useState(defaultStoreId ?? "");
  const [serviceIds, setServiceIds] = useState<string[]>(defaultServiceIds ?? []);
  const [resourceId, setResourceId] = useState(defaultResourceId ?? "");
  const [initialDate] = useState(() => formatJstDate(defaultDate));
  const [date, setDate] = useState(initialDate);
  const initialTime = defaultMinutes == null ? "10:00" : gridTime(defaultMinutes);
  const [time, setTime] = useState(initialTime);
  // 空き枠クリック由来の時刻か（メニュー変更時にリセットするかの判定に使う）。
  const [timeFromSlot, setTimeFromSlot] = useState(false);
  // 枠を利用者が選んだか（欄・空き枠・予定表の空きのクリック）。前の予約から引き継いだ初期値は時刻を伴わないので含めない。
  const [resourceChosen, setResourceChosen] = useState(() => defaultMinutes != null && Boolean(defaultResourceId));
  // rebook 初期値のうち現在選択できないメニューを外したときの警告。
  const [unavailableNotice, setUnavailableNotice] = useState<string | null>(null);

  // 既定は既存客モード（カルテ「次回予約」由来 or 検索）。新規客はタブで切り替える。
  // 既存客は role を問わず customerId で予約する（staff には電話番号がマスク表示
  // されるため、手入力経路では既存客を指定できない）。
  const [mode, setMode] = useState<CreateMode>("existing");
  const [origin, setOrigin] = useState<CreateReservationOrigin>(DEFAULT_CREATE_ORIGIN);

  // 既存客モード: 選択済みの既存客（customerId で予約）。
  const [selectedCustomer, setSelectedCustomer] = useState<SelectedCustomer | null>(
    defaultCustomer?.id
      ? {
          id: defaultCustomer.id,
          displayName: defaultCustomer.displayName,
          displayNameKana: defaultCustomer.displayNameKana ?? null,
          phoneNormalized: defaultCustomer.phone ?? null,
        }
      : null,
  );

  // 新規客モード: 手入力。rebook 由来（customerId あり）は既存客モードで送るため
  // この prefill は使われない。customerId の無い rebook（外部取込等）が新規モードに
  // 落ちたときの再入力を防ぐ。パネルは createDefaults を key に remount されるため、
  // prop 変更は再マウントで反映される（同期 useEffect は不要）。
  const [customerName, setCustomerName] = useState(defaultCustomer?.displayName ?? "");
  const [customerKana, setCustomerKana] = useState(defaultCustomer?.displayNameKana ?? "");
  const [customerPhone, setCustomerPhone] = useState(defaultCustomer?.phone ?? "");
  const [error, setError] = useState<string | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  // 確認ダイアログ。検証済み payload を保持し、null でない間ダイアログを開く。
  const [pendingPayload, setPendingPayload] = useState<CreateReservationPayload | null>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  // 確認画面が新規のお客様の送る内容を持つ間だけ、その電話番号を照会する（specs/010）。
  const phoneMatch = useCustomerPhoneMatch(pendingPayload?.customer?.phone ?? null);

  const [customerSearch, setCustomerSearch] = useState("");
  const [debouncedSearch] = useDebouncedValue(customerSearch, 250);
  const customerSearchQuery = useCustomerSearch(mode === "existing" ? debouncedSearch : "");
  const customerResults = customerSearchQuery.data?.ok ? customerSearchQuery.data.customers : [];

  const selectCustomer = (c: CustomerSearchItem) => {
    setSelectedCustomer({
      id: c.id,
      displayName: c.displayName,
      displayNameKana: c.displayNameKana,
      phoneNormalized: c.phoneNormalized,
    });
    setCustomerSearch("");
    setError(null);
  };

  // 店舗と枠は利用者の選択（state）を書き換えず、描画のたびに導く。
  const target = resolveCreateTarget(settings, storeId, resourceId, resourceChosen);
  const resourceFocus = useFieldGoneFocus(target.resources.kind === "multiple", () => document.getElementById("rcp-date"));

  const storeServices = useMemo(
    () => settings?.services.filter((s) => s.active && s.storeId === target.storeId) ?? [],
    [settings, target.storeId],
  );

  // rebook 初期値のうち現在の店舗メニュー（active）に無い ID は state に残さない
  // （残すと合算から漏れ、送信時に service_not_available で失敗する）。settings は
  // 非同期到着のため、最初に一覧が確定したタイミングで一度だけ分離する。
  const defaultsPruned = useRef(false);
  useEffect(() => {
    if (defaultsPruned.current || !settings) return;
    defaultsPruned.current = true;
    if (!defaultServiceIds?.length) return;
    const { available, unavailable } = splitRebookServiceIds(defaultServiceIds, storeServices);
    if (unavailable.length > 0) {
      setServiceIds(available);
      setUnavailableNotice(
        `以前の予約のメニュー${unavailable.length}件は現在選択できないため、選択から外しました。`,
      );
    }
  }, [settings, storeServices, defaultServiceIds]);

  const selectedServices = useMemo(
    () =>
      serviceIds
        .map((id) => storeServices.find((s) => s.id === id))
        .filter((s): s is (typeof storeServices)[number] => s !== undefined),
    [serviceIds, storeServices],
  );
  const totalMinutes = totalServiceDuration(serviceIds, storeServices);
  const overLimit = isOverSelectionLimit(serviceIds, storeServices);
  // 上限超過中（rebook 初期値の超過など）は空き枠取得を抑止する。
  const durationMinutes = totalMinutes > 0 && !overLimit ? totalMinutes : undefined;
  const rangeRelease = preferredRangeRelease(date, time, preferredEndMinute, durationMinutes);

  const toggleService = (id: string) => {
    setServiceIds((prev) =>
      prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id],
    );
    // 合算時間が変わると空き枠クリックで選んだ時刻は無効になり得るためリセットする。
    setTime((prev) => nextTimeAfterServiceChange(prev, timeFromSlot));
    setTimeFromSlot(false);
    setError(null);
  };

  // メニュー未選択・上限超過中は storeId を渡さず取得自体を止める
  // （durationMinutes 省略だけだと既定時間で無駄な照会が走る）。
  // 既存客モードでは customerId を渡し、その顧客の他店舗/他リソース予約と
  // 重なる枠を候補から除外する（送信時 customer_time_conflict の事前回避）。
  const {
    data: slotsData,
    isFetching: slotsFetching,
    isError: slotsError,
  } = useAvailableSlots(
    durationMinutes !== undefined ? target.storeId || null : null,
    date || null,
    {
      durationMinutes,
      customerId: mode === "existing" ? selectedCustomer?.id ?? null : null,
    },
  );

  const sendableIds = sendableResourceIds(target.resources);
  const slotsByResource = groupSlotsByResource(slotsData, sendableIds);

  const handleSlotClick = (slot: { resourceId: string; startAt: string }) => {
    setResourceId(slot.resourceId);
    const d = new Date(slot.startAt);
    const jstHours = (d.getUTCHours() + 9) % 24;
    const h = String(jstHours).padStart(2, "0");
    const m = String(d.getUTCMinutes()).padStart(2, "0");
    setTime(`${h}:${m}`);
    setTimeFromSlot(true);
    setResourceChosen(true);
  };

  // 店舗を変えたら、前の店舗の枠・メニュー・お客様を空にする（時刻は今どおり残す）。
  // 空き枠で選んだ時刻は、新しい店舗で空いているとは限らないので、今どおり次のメニューの変更で消える。
  const handleStoreChange = (value: string) => {
    setStoreId(value);
    setServiceIds([]);
    setUnavailableNotice(null);
    setResourceId("");
    setResourceChosen(false);
    setSelectedCustomer(null);
    setCustomerSearch("");
  };

  const resetForm = () => {
    setServiceIds([]);
    setUnavailableNotice(null);
    setSelectedCustomer(null);
    setCustomerName("");
    setCustomerKana("");
    setCustomerPhone("");
    setCustomerSearch("");
    setOrigin(DEFAULT_CREATE_ORIGIN);
    setError(null);
  };

  const handleSubmit = () => {
    setError(null);
    const baseValid = target.storeId && serviceIds.length > 0 && target.resources.resourceId && date && time;
    if (!baseValid) {
      setError("必須項目を入力してください");
      return;
    }
    if (overLimit) {
      setError(
        `メニューは最大${MAX_SERVICE_SELECTIONS}件・施術時間の合計${MAX_ADMIN_TOTAL_SERVICE_DURATION_MINUTES}分以内になるように選択を減らしてください`,
      );
      return;
    }

    const startAt = `${date}T${time}:00+09:00`;
    const servicePayload = buildServiceSelectionPayload(serviceIds);
    const customerPart = buildCustomerPart(mode, selectedCustomer?.id ?? null, {
      name: customerName,
      kana: customerKana,
      phone: customerPhone,
    });
    if (!customerPart.ok) {
      setError(customerPart.error);
      return;
    }
    const payloadWithoutKey = {
      storeId: target.storeId,
      ...servicePayload,
      resourceId: target.resources.resourceId,
      startAt,
      origin,
      ...customerPart.part,
    } satisfies ReservationCreatePayloadWithoutKey;
    const signature = createReservationPayloadSignature(payloadWithoutKey);
    const keyState = resolveReservationCreateKey(
      idempotencyStateRef.current,
      signature,
      () => crypto.randomUUID(),
    );
    idempotencyStateRef.current = keyState;
    const payload: CreateReservationPayload = {
      idempotencyKey: keyState.key,
      ...payloadWithoutKey,
    };

    // 手動予約は誤操作の影響が大きい(顧客に確定通知が飛ぶ)ため、送信前に内容確認を挟む。
    // 検証済みの payload を保持してダイアログを開き、確定は handleConfirm で行う。
    setPendingPayload(payload);
  };

  const handleConfirm = () => {
    if (!pendingPayload) return;
    create(pendingPayload, {
      onSuccess: () => {
        idempotencyStateRef.current = null;
        setPendingPayload(null);
        resetForm();
        onClose();
      },
      // API エラーのトーストは useCreateReservation フックの onError が表示する
      // (ここで重ねて showErrorToast すると二重表示になる)。失敗時は key を
      // 保持する(手動リトライで同じ内容を再送すれば replay される)。
    });
  };

  // Closing unmounts this form. Protect entered and rebooked details, while the
  // schedule's default store, resource and time alone remain a pristine form.
  const isDirty = serviceIds.length > 0 || selectedCustomer !== null ||
    [customerSearch, customerName, customerKana, customerPhone].some((value) => value.trim().length > 0) ||
    storeId !== (defaultStoreId ?? "") || resourceId !== (defaultResourceId ?? "") ||
    date !== initialDate || time !== initialTime || origin !== DEFAULT_CREATE_ORIGIN;
  const requestClose = () => {
    if (isPending) return;
    if (isDirty) setDiscardOpen(true);
    else onClose();
  };
  const confirmation = confirmationCustomer(mode, selectedCustomer, customerName, phoneMatch);

  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) requestClose(); }}>
      <SheetContent side="right" className="w-full sm:max-w-md" aria-describedby={undefined}>
        <SheetTitle className="sr-only">予約作成</SheetTitle>
        <div className="space-y-4 pt-4">
          {/* pr-8: 44px Close (右端 52px 占有) と見出しブロックの重なり回避。 */}
          <h3 className="pr-8 text-lg font-semibold">新規予約</h3>

          <Separator />

          <div className="space-y-3">
            {!target.soleStore && (
              <Field id="rcp-store" label="店舗">
                <Select value={storeId} onValueChange={handleStoreChange}>
                  <SelectTrigger id="rcp-store"><SelectValue placeholder="店舗を選択" /></SelectTrigger>
                  <SelectContent>
                    {settings?.stores.map((s) => (
                      <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}

            <ServiceSelectionFieldset
              storeId={target.storeId}
              services={storeServices}
              selectedIds={serviceIds}
              totalMinutes={totalMinutes}
              overLimit={overLimit}
              unavailableNotice={unavailableNotice}
              onToggle={toggleService}
            />

            {target.resources.kind === "multiple" && (
              <Field id="rcp-resource" label="リソース">
                <Select value={target.resources.resourceId} onValueChange={(value) => { setResourceId(value); setResourceChosen(true); }}>
                  <SelectTrigger id="rcp-resource" {...resourceFocus}><SelectValue placeholder="リソースを選択" /></SelectTrigger>
                  <SelectContent>
                    {target.resources.resources.map((r) => (
                      <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            {/* 設定の取得後に文言が入っても読み上げられるよう、通知欄は常に置く（role="status" ではなく <output> の暗黙のロール）。 */}
            <output className="block text-sm text-muted-foreground empty:sr-only">
              {target.resources.kind === "none" && NO_RESOURCE_CREATE_NOTICE}
            </output>

            {defaultMinutes !== null && preferredEndMinute !== undefined && (
              <p className="text-sm text-muted-foreground">
                ご希望の時間帯は {initialDate} {initialTime}〜{gridTime(preferredEndMinute)} です。
              </p>
            )}
            {rangeRelease && (
              <p className="text-sm text-muted-foreground">
                選択したメニューの施術時間は{totalMinutes}分です。清掃後に枠が空く時刻は {rangeRelease} です。
              </p>
            )}
            <div className="grid grid-cols-2 gap-2">
              <Field id="rcp-date" label="日付">
                <Input id="rcp-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
              </Field>
              <Field id="rcp-time" label="時間">
                <Input id="rcp-time" type="time" value={time} onChange={(e) => { setTime(e.target.value); setTimeFromSlot(false); }} step="300" />
              </Field>
            </div>
          </div>

          {settings && target.storeId && date && serviceIds.length > 0 && !overLimit && (
            <>
              <Separator />
              <Field label="空き枠">
                {renderSlotsField({
                  fetching: slotsFetching,
                  failed: slotsError || slotsData?.ok === false,
                  slotsByResource,
                  resourceId: target.resources.resourceId,
                  // 選び直しの間に枠が 1 つだけ残ったときも、見出しは出さない（FR-007）。
                  showResourceNames: sendableIds.length > 1,
                  time,
                  onSlotClick: handleSlotClick,
                })}
              </Field>
            </>
          )}

          <Separator />

          <Field id="rcp-origin" label="予約経路">
            <Select value={origin} onValueChange={(v) => setOrigin(v as CreateReservationOrigin)}>
              <SelectTrigger id="rcp-origin"><SelectValue /></SelectTrigger>
              <SelectContent>
                {RESERVATION_ORIGIN_OPTIONS.map((o) => (
                  <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>

          <Separator />

          <CustomerFields
            mode={mode}
            isStaff={!isPrivileged}
            selectedCustomer={selectedCustomer}
            customerSearch={customerSearch}
            searchOpen={customerSearch.trim().length > 0}
            searchLoading={
              customerSearchQuery.isFetching || debouncedSearch !== customerSearch.trim()
            }
            searchError={customerSearchQuery.isError}
            searchTruncated={customerSearchQuery.data?.truncated ?? false}
            customerResults={customerResults}
            customerName={customerName}
            customerKana={customerKana}
            customerPhone={customerPhone}
            onExistingMode={() => {
              setMode("existing");
              setError(null);
            }}
            onNewMode={() => {
              setMode("new");
              setSelectedCustomer(null);
              setError(null);
            }}
            onCustomerSearchChange={setCustomerSearch}
            onCustomerSelect={selectCustomer}
            onCustomerClear={() => setSelectedCustomer(null)}
            onCustomerNameChange={setCustomerName}
            onCustomerKanaChange={setCustomerKana}
            onCustomerPhoneChange={setCustomerPhone}
          />

          {error && (
            <p className="text-sm text-destructive" role="alert">{error}</p>
          )}

          <div className="flex gap-2">
            <Button variant="outline" className="flex-1" onClick={requestClose} disabled={isPending}>
              キャンセル
            </Button>
            <Button ref={submitRef} className="flex-1" onClick={handleSubmit} disabled={isPending || target.saveBlocked}>
              {isPending ? "作成中..." : "予約作成"}
            </Button>
          </div>

          <ReservationConfirmationDialog
            open={pendingPayload !== null}
            pending={isPending}
            customerName={confirmation.name}
            customerNotice={confirmation.notice}
            storeName={target.storeName ?? target.storeId}
            serviceNames={confirmationServiceNames(selectedServices, serviceIds)}
            totalMinutes={totalMinutes}
            resourceName={confirmationResourceName(target.resources, pendingPayload?.resourceId, settings?.resources ?? [])}
            date={date}
            time={time}
            returnFocusRef={submitRef}
            onClose={() => setPendingPayload(null)}
            onConfirm={handleConfirm}
          />
          <PendingConfirmDialog
            open={discardOpen}
            pending={isPending}
            title="予約の入力を取り消しますか？"
            description="入力した内容は失われます。取り消してもよろしいですか？"
            confirmLabel="取り消す"
            cancelLabel="編集に戻る"
            destructive
            onOpenChange={setDiscardOpen}
            onConfirm={() => { setDiscardOpen(false); onClose(); }}
          />
        </div>
      </SheetContent>
    </Sheet>
  );
}
