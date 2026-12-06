import { useState, useMemo, useEffect, useRef, useSyncExternalStore, type KeyboardEvent } from "react";
import { onlineManager } from "@tanstack/react-query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useLocation, useSearchParams } from "react-router";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { SortableHead, type SortDir } from "@/components/ui/sortable-head";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Card } from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { CustomerDetailPanel } from "@/components/customers/customer-detail-panel";
import { AddCustomerDialog } from "@/components/customers/add-customer-dialog";
import { CustomerSearchHints } from "@/components/customers/customer-search-hints";
import {
  useCustomerList,
  useCustomerSearch,
  useMergeCandidates,
  useCustomerMerge,
} from "@/hooks/use-customers";
import { useAuth } from "@/hooks/use-auth";
import { useReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { loginScope } from "@/providers/auth-context";
import { useStores } from "@/hooks/use-stores";
import { formatDateDisplay } from "@/lib/timeline";
import { isShortPhoneQuery, needsFullPhoneHint } from "@/lib/customer-search-hints";
import type {
  CustomerListItem,
  CustomerSearchItem,
  MergeCandidateCustomer,
  MergeCandidateGroup,
} from "@/types/api";

function pickBestMergeTarget(
  customers: MergeCandidateCustomer[],
): MergeCandidateCustomer | null {
  let best: MergeCandidateCustomer | null = null;
  for (const c of customers) {
    if (c.blockStatus === "blocked") continue;
    if (best === null) {
      best = c;
      continue;
    }
    if (c.lastReservationAt !== null && best.lastReservationAt !== null) {
      if (c.lastReservationAt > best.lastReservationAt) best = c;
    } else if (c.lastReservationAt !== null) {
      best = c;
    }
  }
  return best;
}

const PAGE_SIZE = 200;

// Re-render when the connection changes, so a wait for a paused refetch notices going offline.
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const isOnlineNow = () => onlineManager.isOnline();

export default function CustomersPage() {
  const location = useLocation();
  const [fromSchedule, setFromSchedule] = useState(() => location.state?.fromSchedule === true);
  const { isPrivileged, user, calendarV2, menuChange: menuChangeOn } = useAuth();
  // One hook per screen: its key and unknown result outlive the detail (spec 011 D10).
  const menuChange = useReservationMenuChange({ scope: loginScope(user), enabled: menuChangeOn === true });
  // 店舗に紐付いていない staff アカウントはサーバー側で全部 403 になる
  // (createAdminCustomer / staffMayActOnCustomer とも store_id 無しで fail-closed)。
  // 押せば必ず失敗するボタンは出さない。owner/system_admin は店舗を持たない。
  const canManageCustomers = isPrivileged || user.storeId != null;
  const { stores, selectedStoreId, selectStore, isStoreFixed } = useStores();
  // Staff are hard-scoped to their own store server-side; the store filter only applies
  // to owner / system_admin (isStoreFixed === false). null = all stores.
  const storeFilter = isStoreFixed ? null : selectedStoreId;
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useDebouncedValue(searchQuery);
  const [offset, setOffset] = useState(0);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string | null>(null);
  const [originReservationId, setOriginReservationId] = useState<string | null>(null);
  // The customer the today column switched to: that chart opens new, and focus goes back to the column.
  const [todaySwitchTo, setTodaySwitchTo] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  // UX-22: the list unmounts while a chart is open, so closing the chart would leave focus on <body>.
  // The row the chart was opened from (or the heading) takes it back: see the effect below.
  const returnRowId = useRef<string | null>(null);
  const chartWasOpen = useRef(false);
  const pageRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openFromRow = (customerId: string) => {
    returnRowId.current = customerId;
    setSelectedCustomerId(customerId);
  };
  // Drop a pending focus return. It only writes refs, so the effects below can call it without
  // listing it as a dependency.
  const forgetFocusReturn = () => {
    chartWasOpen.current = false;
    returnRowId.current = null;
  };

  // 予約管理の顧客名リンクから `/customers?customerId=<id>` で遷移してきたとき、
  // 詳細パネルを直接開く。パラメータは replace で消費し、戻る操作で再度開かない。
  // URL 由来の値は API パス (/api/admin/customers/{id}) に連結されるため、ID 形式を
  // 検証してから使う (`../settings` のようなパストラバーサル値で別 API へ到達させない)。
  // 不正値でもパラメータ自体は消費して URL から消す。
  useEffect(() => {
    const customerId = searchParams.get("customerId");
    if (customerId === null) return;
    if (/^[A-Za-z0-9_-]{1,128}$/.test(customerId)) {
      // A link opened this chart, not a row: closing it focuses the heading.
      returnRowId.current = null;
      setSelectedCustomerId(customerId);
      setTodaySwitchTo(null);
      const reservationId = searchParams.get("reservationId");
      setOriginReservationId(reservationId && /^[A-Za-z0-9_-]{1,128}$/.test(reservationId) ? reservationId : null);
    }
    const next = new URLSearchParams(searchParams);
    next.delete("customerId");
    next.delete("reservationId");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Reset to the first page whenever the store filter changes — whether from this
  // page's Select OR an external change via the shared StoreProvider (header switcher,
  // another page). A stale offset past the new store's total would show an empty page. (devin)
  useEffect(() => {
    setOffset(0);
  }, [storeFilter]);

  const isSearchMode = !showArchived && searchQuery.trim().length > 0;
  const shortPhoneQuery = isSearchMode && isShortPhoneQuery(searchQuery);
  // 入力変更直後は前の検索結果を選べないよう、debounce の待ち時間も読み込み中にする。
  const isDebouncing = searchQuery.trim() !== debouncedQuery;
  const listQuery = useCustomerList(offset, showArchived, storeFilter);
  const searchResult = useCustomerSearch(debouncedQuery, storeFilter);

  const listData = listQuery.data;
  const searchData = searchResult.data;

  const totalPages = listData ? Math.ceil(listData.total / PAGE_SIZE) : 0;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  const isPending = isSearchMode ? !shortPhoneQuery && (isDebouncing || searchResult.isPending) : listQuery.isPending;
  const isError = isSearchMode ? !shortPhoneQuery && !isDebouncing && searchResult.isError : listQuery.isError;
  const refetch = isSearchMode ? searchResult.refetch : listQuery.refetch;
  // A paused refetch is still unsettled: TanStack Query pauses one while the tab is hidden too,
  // and resumes it when the tab comes back. Only a pause while offline (onlineManager is what the
  // retry checks) may not end soon, and its rows are the old ones.
  const isPaused = isSearchMode ? searchResult.isPaused : listQuery.isPaused;
  const isFetching = (isSearchMode ? searchResult.isFetching : listQuery.isFetching) || isPaused;
  const isOnline = useSyncExternalStore(subscribeOnline, isOnlineNow, () => true);
  const isOfflinePaused = isPaused && !isOnline;

  // After a chart closes, focus the row the chart was opened from, once the list is back and
  // settled (archive and delete refetch it without that customer). The heading takes focus when
  // no row opened the chart (a link, a new customer), the row is not shown (archived, deleted,
  // another page) or the list cannot settle now (a refetch paused offline). Focus the user already
  // put somewhere stays there.
  useEffect(() => {
    if (selectedCustomerId !== null) {
      chartWasOpen.current = true;
      return;
    }
    if (!chartWasOpen.current) return;
    const rowId = returnRowId.current;
    // Only a row needs the settled list; the heading is there already.
    if (rowId !== null && !isOfflinePaused && (isPending || isFetching)) return;
    forgetFocusReturn();
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const row = rowId === null || isOfflinePaused ? undefined : [...(pageRef.current?.querySelectorAll<HTMLElement>("[data-customer-id]") ?? [])]
      .find((el) => el.dataset.customerId === rowId);
    (row ?? headingRef.current)?.focus();
  }, [selectedCustomerId, isPending, isFetching, isOfflinePaused]);

  // While the list settles, the user acting anywhere cancels the move, so the list does not jump
  // back to the row afterwards: the inputs schedule-v2's return uses (press, touch, key, wheel,
  // click), plus focus moving. The repeats of a held key do not count.
  useEffect(() => {
    if (selectedCustomerId !== null) return;
    const cancel = (event: Event) => {
      if ("repeat" in event && event.repeat) return;
      forgetFocusReturn();
    };
    const inputs = ["pointerdown", "touchstart", "keydown", "wheel", "click", "focusin"] as const;
    for (const type of inputs) document.addEventListener(type, cancel, { capture: true, passive: true });
    return () => {
      for (const type of inputs) document.removeEventListener(type, cancel, { capture: true });
    };
  }, [selectedCustomerId]);

  const listRows: CustomerListItem[] = useMemo(
    () => listData?.customers ?? [],
    [listData],
  );

  const searchRows: CustomerSearchItem[] = useMemo(
    () => (searchData?.ok ? searchData.customers : []),
    [searchData],
  );

  let searchPlaceholder: string;
  if (showArchived) {
    searchPlaceholder = "アーカイブ一覧では検索できません";
  } else if (isPrivileged) {
    searchPlaceholder = "名前・カナ・電話番号で検索...";
  } else {
    searchPlaceholder = "名前・カナ・電話番号（全桁）で検索...";
  }

  return (
    <div ref={pageRef} className="space-y-4 p-4 sm:p-6">
      <div className="space-y-4">
      {selectedCustomerId === null && <>
      {isPrivileged && <MergeCandidatesSection />}

      <div className="flex flex-wrap items-center gap-3">
        <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-bold outline-hidden">顧客</h1>
        {!isStoreFixed && (
          <Select
            value={selectedStoreId ?? "all"}
            onValueChange={(v) => selectStore(v === "all" ? null : v)}
          >
            <SelectTrigger className="w-36" aria-label="店舗で絞り込み">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全店舗</SelectItem>
              {stores.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Input
          type="text"
          aria-label="顧客を検索"
          value={searchQuery}
          onChange={(e) => { setSearchQuery(e.target.value); setOffset(0); }}
          placeholder={searchPlaceholder}
          className="max-w-xs"
          // 検索 API はアーカイブ済みを返さないため、アーカイブ表示中は検索を無効化
          // (検索を始めると通常顧客が出る混乱を防ぐ)。(gemini)
          disabled={showArchived}
        />
        {/* アーカイブ済み一覧はスタッフにも開いている: 自分でアーカイブした顧客を
            自分で戻すための唯一の導線。行はサーバー側で自店舗に絞られる。 */}
        <Button
          variant={showArchived ? "default" : "outline"}
          size="sm"
          onClick={() => {
            // アーカイブ表示へ切替時、既存の検索語が残ると isSearchMode が真の
            // まま通常顧客の検索結果を表示し続ける (UIはアーカイブと表示)。
            // debouncedQuery も同期クリアして 300ms の残留窓を無くす。(devin/codex)
            setShowArchived((v) => !v);
            setOffset(0);
            setSearchQuery("");
            setDebouncedQuery("");
          }}
          aria-pressed={showArchived}
        >
          {showArchived ? "通常の顧客を表示" : "アーカイブ済みを表示"}
        </Button>
        {!showArchived && canManageCustomers && (
          <Button size="sm" onClick={() => setAddOpen(true)}>
            顧客を追加
          </Button>
        )}
      </div>

      {isError && (
        <div className="space-y-2" role="alert">
          <p className="text-sm text-destructive">顧客データの取得に失敗しました。</p>
          <Button variant="outline" size="sm" onClick={() => void refetch()}>
            再読み込み
          </Button>
        </div>
      )}

      {isPending && (
        <div className="space-y-2">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      )}

      {shortPhoneQuery && <CustomerSearchHints showShortPhoneHint showFullPhoneHint={!isPrivileged} className="text-sm text-muted-foreground" />}

      {!shortPhoneQuery && !isPending && !isError && isSearchMode && (
        <SearchResultTable
          rows={searchRows}
          showFullPhoneHint={needsFullPhoneHint(debouncedQuery, !isPrivileged)}
          truncated={searchData?.truncated}
          onSelect={openFromRow}
        />
      )}

      {!isPending && !isError && !isSearchMode && (
        <>
          <CustomerListTable
            rows={listRows}
            onSelect={openFromRow}
            showArchived={showArchived}
            isStoreFiltered={storeFilter !== null || isStoreFixed}
          />

          {totalPages > 1 && (
            <div className="flex items-center justify-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
              >
                前へ
              </Button>
              <span className="text-sm text-muted-foreground">
                {currentPage} / {totalPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={currentPage >= totalPages}
                onClick={() => setOffset((o) => o + PAGE_SIZE)}
              >
                次へ
              </Button>
            </div>
          )}

          {listData && (
            <p className="text-sm text-muted-foreground">
              {showArchived ? "アーカイブ済み" : "全"}{listData.total}件
            </p>
          )}
        </>
      )}

      </>}
      </div>
      <CustomerDetailPanel
        key={`${user.email}:${user.storeId ?? ""}:${user.role}:${selectedCustomerId ?? ""}`}
        customerId={selectedCustomerId}
        originReservationId={originReservationId}
        returnToSchedule={fromSchedule}
        look={calendarV2 ? "calendar-v2" : undefined}
        menuChange={menuChange}
        // Today column: open that reservation's customer; 予約詳細に戻る then opens it in place (no history entry).
        onSwitchCustomer={(customerId, reservationId) => { setSelectedCustomerId(customerId); setOriginReservationId(reservationId); setFromSchedule(false); setTodaySwitchTo(customerId); }}
        focusToday={todaySwitchTo !== null && todaySwitchTo === selectedCustomerId}
        onClose={(options) => {
          // 次回予約 left for the schedule: the list shows for a moment, but nothing on it takes focus.
          if (options?.leavingPage) forgetFocusReturn();
          setSelectedCustomerId(null);
          setOriginReservationId(null);
          setTodaySwitchTo(null);
        }}
      />

      {/* 顧客の手動追加は全 role。スタッフが登録した顧客は自店舗の顧客として
          記録されるので、追加直後に詳細を開いても 403 にならない。 */}
      <AddCustomerDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        // 追加後は新規顧客の詳細パネルを開く (一覧/検索は invalidate 済み)。
        onCreated={(id) => setSelectedCustomerId(id)}
      />
    </div>
  );
}

type CustomerSortKey = "displayName" | "visitCount" | "lastVisitAt";

// クリック/キーボード(Enter・Space)で開ける行の共通 props。メイン一覧と検索結果テーブルで
// 列構成が異なるため <TableRow> だけ共通化する（列は各テーブル側で個別に描く）。
export function customerRowProps(c: { id: string; displayName: string }, onSelect: (id: string) => void) {
  return {
    tabIndex: 0,
    "aria-label": `${c.displayName}の顧客詳細を開く`,
    "data-customer-id": c.id,
    className: "cursor-pointer hover:bg-muted/50 active:bg-muted/70",
    onClick: () => onSelect(c.id),
    onKeyDown: (e: KeyboardEvent<HTMLTableRowElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect(c.id);
      }
    },
  };
}

// 昇順の三方比較。null は呼び出し側で除外済み前提。
function compareAsc(av: string, bv: string): number {
  if (av < bv) return -1;
  if (av > bv) return 1;
  return 0;
}

// 空状態メッセージ導出。表示分岐と一致させるため一元化。
function emptyStateMessage(showArchived: boolean, isStoreFiltered: boolean): string {
  if (showArchived && isStoreFiltered) return "この店舗にアーカイブ済みの顧客はいません";
  if (showArchived) return "アーカイブ済みの顧客はいません";
  if (isStoreFiltered) return "この店舗に登録されている顧客はいません";
  return "顧客がまだ登録されていません";
}

export function CustomerListTable({
  rows,
  onSelect,
  showArchived,
  isStoreFiltered,
}: Readonly<{
  rows: CustomerListItem[];
  onSelect: (id: string) => void;
  showArchived: boolean;
  isStoreFiltered: boolean;
}>) {
  const [sortKey, setSortKey] = useState<CustomerSortKey>("displayName");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  const toggleSort = (key: CustomerSortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const sortedRows = useMemo(() => {
    const items = [...rows];
    items.sort((a, b) => {
      let cmp: number;
      if (sortKey === "visitCount") {
        cmp = a.visitCount - b.visitCount;
      } else if (sortKey === "lastVisitAt") {
        // null は常に末尾（昇順・降順に関わらず）。
        const av = a.lastVisitAt;
        const bv = b.lastVisitAt;
        if (av === bv) cmp = 0;
        else if (av == null) return 1;
        else if (bv == null) return -1;
        else cmp = compareAsc(av, bv);
      } else {
        // 五十音順: フリガナ優先 + localeCompare("ja")。`<`/`>` のコードポイント
        // 比較だと漢字名が辞書順にならないため。
        const av = a.displayNameKana || a.displayName || "";
        const bv = b.displayNameKana || b.displayName || "";
        cmp = av.localeCompare(bv, "ja");
      }
      return sortDir === "asc" ? cmp : -cmp;
    });
    return items;
  }, [rows, sortKey, sortDir]);

  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <SortableHead sortKeyName="displayName" activeKey={sortKey} sortDir={sortDir} onToggle={toggleSort}>名前</SortableHead>
            <TableHead>カナ</TableHead>
            <TableHead>電話</TableHead>
            <TableHead>状態</TableHead>
            <SortableHead sortKeyName="visitCount" activeKey={sortKey} sortDir={sortDir} onToggle={toggleSort}>来店</SortableHead>
            <SortableHead sortKeyName="lastVisitAt" activeKey={sortKey} sortDir={sortDir} onToggle={toggleSort}>最終来店</SortableHead>
            <TableHead>メモ</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {sortedRows.length === 0 && (
            <TableRow>
              <TableCell colSpan={7} className="text-center text-muted-foreground">
                {emptyStateMessage(showArchived, isStoreFiltered)}
              </TableCell>
            </TableRow>
          )}
          {sortedRows.map((c) => (
            <TableRow key={c.id} {...customerRowProps(c, onSelect)}>
              <TableCell className="text-sm font-medium">{c.displayName}</TableCell>
              <TableCell className="text-sm text-muted-foreground">
                {c.displayNameKana ?? ""}
              </TableCell>
              <TableCell className="text-sm">{c.phoneNormalizedMasked}</TableCell>
              <TableCell>
                <Badge variant={c.blockStatus === "blocked" ? "destructive" : "secondary"}>
                  {c.blockStatus === "blocked" ? "ブロック" : "有効"}
                </Badge>
              </TableCell>
              <TableCell className="text-sm">{c.visitCount}回</TableCell>
              <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                {c.lastVisitAt ? formatDateDisplay(new Date(c.lastVisitAt)) : "—"}
              </TableCell>
              <TableCell
                className="max-w-[160px] text-xs text-muted-foreground"
                title={c.memo ?? undefined}
              >
                <span className="line-clamp-2">{c.memo ?? ""}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function SearchResultTable({
  rows,
  showFullPhoneHint = false,
  truncated = false,
  onSelect,
}: Readonly<{
  rows: CustomerSearchItem[];
  showFullPhoneHint?: boolean;
  truncated?: boolean;
  onSelect: (id: string) => void;
}>) {
  return (
    <div className="overflow-x-auto rounded-md border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>名前</TableHead>
            <TableHead>カナ</TableHead>
            <TableHead>状態</TableHead>
            <TableHead>メモ</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && (
            <TableRow>
              <TableCell colSpan={4} className="text-center text-muted-foreground">
                該当する顧客が見つかりません
                <CustomerSearchHints showFullPhoneHint={showFullPhoneHint} />
              </TableCell>
            </TableRow>
          )}
          {rows.map((c) => (
            <TableRow key={c.id} {...customerRowProps(c, onSelect)}>
              <TableCell className="text-sm font-medium">{c.displayName}</TableCell>
              <TableCell className="text-sm text-muted-foreground">
                {c.displayNameKana ?? ""}
              </TableCell>
              <TableCell>
                <Badge variant={c.blockStatus === "blocked" ? "destructive" : "secondary"}>
                  {c.blockStatus === "blocked" ? "ブロック" : "有効"}
                </Badge>
              </TableCell>
              <TableCell
                className="max-w-[160px] text-xs text-muted-foreground"
                title={c.memo ?? undefined}
              >
                <span className="line-clamp-2">{c.memo ?? ""}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <CustomerSearchHints truncated={truncated} className="p-3 text-sm text-muted-foreground" />
    </div>
  );
}

type MergePair = { source: MergeCandidateCustomer; target: MergeCandidateCustomer };

function MergeCandidatesSection() {
  const { data, isPending, isError } = useMergeCandidates();
  const merge = useCustomerMerge();
  const [pending, setPending] = useState<MergePair | null>(null);

  const groups = data?.groups ?? [];
  // 読み込み中・エラーで黙って消えると、重複が無いのか取得に失敗したのか
  // 判別できない。状態を明示してから空の場合のみ非表示にする。
  if (isPending) {
    return (
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">統合候補（重複の可能性）</h2>
        <Skeleton className="h-24 w-full" />
      </section>
    );
  }
  if (isError) {
    return (
      <section className="space-y-2">
        <h2 className="text-lg font-semibold">統合候補（重複の可能性）</h2>
        <p className="text-sm text-destructive">
          統合候補の取得に失敗しました。再読み込みしてください。
        </p>
      </section>
    );
  }
  if (groups.length === 0) return null;

  const confirmMerge = () => {
    if (!pending) return;
    merge.mutate(
      { sourceId: pending.source.id, targetId: pending.target.id },
      { onSuccess: () => setPending(null) },
    );
  };

  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-lg font-semibold">統合候補（重複の可能性）</h2>
        <p className="text-sm text-muted-foreground">
          電話番号が同じ顧客レコードをまとめました。重複の場合は統合してください。
        </p>
      </div>

      {groups.map((group) => (
        <MergeCandidateGroupCard
          key={group.groupId}
          group={group}
          onMerge={(source, target) => setPending({ source, target })}
        />
      ))}

      {data?.truncated && (
        <p className="text-sm text-muted-foreground">
          重複候補が多数あります。統合を進めると残りが表示されます。
        </p>
      )}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && merge.isPending) return;
          if (!open) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>顧客統合の確認</AlertDialogTitle>
            <AlertDialogDescription>
              {pending
                ? `${pending.source.displayName} を ${pending.target.displayName} に統合します。`
                : ""}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="text-sm text-muted-foreground">
            元の顧客レコードは無効化され、予約は統合先に再紐付されます。この操作は取り消せません。
          </p>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={merge.isPending}>キャンセル</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); confirmMerge(); }}
              disabled={merge.isPending}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {merge.isPending ? "統合中..." : "統合する"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function MergeCandidateGroupCard({
  group,
  onMerge,
}: Readonly<{
  group: MergeCandidateGroup;
  onMerge: (source: MergeCandidateCustomer, target: MergeCandidateCustomer) => void;
}>) {
  const target = pickBestMergeTarget(group.customers);

  return (
    <Card className="overflow-x-auto p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>氏名</TableHead>
            <TableHead>フリガナ</TableHead>
            <TableHead>電話末尾</TableHead>
            <TableHead>最終予約</TableHead>
            <TableHead>状態</TableHead>
            <TableHead>操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {group.customers.map((c) => (
            <TableRow key={c.id}>
              <TableCell className="text-sm font-medium">{c.displayName}</TableCell>
              <TableCell className="text-sm text-muted-foreground">
                {c.displayNameKana ?? ""}
              </TableCell>
              <TableCell className="text-sm">{c.phoneNormalizedMasked}</TableCell>
              <TableCell className="whitespace-nowrap text-sm text-muted-foreground">
                {c.lastReservationAt ? formatDateDisplay(new Date(c.lastReservationAt)) : "—"}
              </TableCell>
              <TableCell>
                <Badge variant={c.blockStatus === "blocked" ? "destructive" : "secondary"}>
                  {c.blockStatus === "blocked" ? "ブロック中" : "有効"}
                </Badge>
              </TableCell>
              <TableCell>
                <MergeActionCell customer={c} target={target} onMerge={onMerge} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function MergeActionCell({
  customer,
  target,
  onMerge,
}: Readonly<{
  customer: MergeCandidateCustomer;
  target: MergeCandidateCustomer | null;
  onMerge: (source: MergeCandidateCustomer, target: MergeCandidateCustomer) => void;
}>) {
  if (target === null) {
    return <span className="text-sm text-muted-foreground">—</span>;
  }
  if (customer.id === target.id) {
    return <span className="text-sm text-muted-foreground">(統合先)</span>;
  }
  if (customer.blockStatus === "blocked") {
    return <span className="text-sm text-muted-foreground">ブロック中</span>;
  }
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => onMerge(customer, target)}
      aria-label={`${customer.displayName} を ${target.displayName} に統合`}
    >
      統合
    </Button>
  );
}
