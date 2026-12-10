import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { StoreSelect } from "@/components/ui/store-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useServiceList } from "@/hooks/use-services";
import { useStores } from "@/hooks/use-stores";
import { useAuth } from "@/hooks/use-auth";
import { useSettings } from "@/hooks/use-settings";
import { SettingsLoadError } from "@/components/settings/settings-tab-status";
import { ServiceDetailPanel } from "@/components/menu/service-detail-panel";
import { ServiceCreateDialog } from "@/components/menu/service-create-dialog";

export default function MenuPage() {
  const { isPrivileged, user } = useAuth();
  const { stores, selectedStoreId, selectStore } = useStores();
  const { serviceList, storeNames, isPending } = useServiceList(selectedStoreId);
  const { data: settingsData, isError, refetch } = useSettings();
  // 組み合わせ割引のカテゴリ候補用に全店舗のメニュー名が要る (同じ queryKey なので追加フェッチなし)。
  const { serviceList: allServices } = useServiceList(null);

  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  // 画面を開いている間だけの見え方の選び。保存せず、店舗を切り替えても変えない (spec 012 FR-003)。
  const [showInactive, setShowInactive] = useState(false);
  const [toggleStatus, setToggleStatus] = useState("");
  const showInactiveRef = useRef<HTMLInputElement>(null);

  // 隠れている件数は、表と同じ serviceList から数える (食い違わない)。
  const inactiveCount = serviceList.filter((s) => !s.active).length;
  const visibleServices = showInactive ? serviceList : serviceList.filter((s) => s.active);

  const selectedService = visibleServices.find((s) => s.id === selectedServiceId) ?? null;

  // 選んでいた行が一覧から消えたら (無効化・削除・読み込み直し・選びを外す)、選びも外す。
  // 外さないと、同じ ID のメニューが戻ったときに、パネルが勝手に開き直る。
  useEffect(() => {
    if (selectedServiceId !== null && !isPending && selectedService === null) {
      setSelectedServiceId(null);
    }
  }, [selectedServiceId, isPending, selectedService]);

  // 閉じた後のフォーカスの行き先は、閉じる時点でここが決める。Radix の返しは、トリガーの無い
  // 詳細パネルでは body に落ちるので当てにしない (research.md R4)。
  const rowRefs = useRef(new Map<string, HTMLTableRowElement>());
  const openedIdRef = useRef<string | null>(null);
  const deletedIdRef = useRef<string | null>(null);

  const openService = (id: string) => {
    openedIdRef.current = id;
    setSelectedServiceId(id);
  };

  const handleCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    const openedId = openedIdRef.current;
    const deleted = openedId !== null && deletedIdRef.current === openedId;
    deletedIdRef.current = null;
    const row = openedId === null ? undefined : rowRefs.current.get(openedId);
    // 削除が成功して無効を出していないときは、行がまもなく消える。再取得が閉じる動きより遅くても、
    // 行ではなく checkbox へ渡す。
    const target = row && !(deleted && !showInactive) ? row : showInactiveRef.current;
    target?.focus();
  };

  // 結果の案内は選んだ店舗の件数なので、店舗を切り替えたら消す (前の店舗の件数を読み上げに残さない)。
  useEffect(() => {
    setToggleStatus("");
  }, [selectedStoreId]);

  const toggleShowInactive = (checked: boolean) => {
    setShowInactive(checked);
    setToggleStatus(
      checked ? `無効のメニューを ${inactiveCount} 件表示しました` : "無効のメニューを隠しました",
    );
  };

  // staff は自店舗のメニューを追加・編集できる。サーバ側は settings-services.ts の
  // isAdminAllowedForStoreSettings で既に自店舗 staff を許可済みで、/api/admin/settings も
  // staff には自店舗の services / stores しか返さないため、ここは同じ境界の表示ゲート。
  const isStoreScopedStaff = user.role === "staff" && user.storeId !== null;
  const canManageMenus = isPrivileged || isStoreScopedStaff;
  // The panel keeps showing the last menu while it closes (its lastServiceRef), so its buttons go by that menu too.
  const lastSelectedRef = useRef(selectedService);
  if (selectedService) lastSelectedRef.current = selectedService;
  const openedService = selectedService ?? lastSelectedRef.current;
  const canEditSelected =
    isPrivileged ||
    (isStoreScopedStaff && openedService !== null && openedService.storeId === user.storeId);

  let menuContent: ReactNode;
  if (isError && !settingsData) {
    menuContent = <SettingsLoadError onRetry={() => { void refetch(); }} />;
  } else if (isPending) {
    menuContent = (
      <div className="space-y-2">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    );
  } else {
    menuContent = (
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>メニュー名</TableHead>
              <TableHead>所要時間</TableHead>
              <TableHead>料金</TableHead>
              <TableHead>店舗</TableHead>
              <TableHead className="max-sm:hidden">状態</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleServices.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="text-center text-muted-foreground">
                  {serviceList.length === 0
                    ? "メニューがありません"
                    : "使っているメニューがありません。無効のメニューを見るには、「無効のメニューも表示」を選んでください。"}
                </TableCell>
              </TableRow>
            ) : (
              visibleServices.map((s) => (
                <TableRow
                  key={s.id}
                  tabIndex={0}
                  aria-label={`${s.name}の詳細を開く`}
                  className="cursor-pointer hover:bg-muted/50"
                  ref={(element) => {
                    if (!element) return;
                    rowRefs.current.set(s.id, element);
                    // 行が外れるとき、フォーカスを持ったまま外れたら checkbox へ渡す。同じ行の再描画での
                    // 付け替えでは、要素がまだ DOM にあるので動かさない。
                    return () => {
                      if (rowRefs.current.get(s.id) === element) rowRefs.current.delete(s.id);
                      if (document.activeElement !== element) return;
                      queueMicrotask(() => {
                        if (!element.isConnected && document.activeElement === document.body) {
                          showInactiveRef.current?.focus();
                        }
                      });
                    };
                  }}
                  onClick={() => openService(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openService(s.id);
                    }
                  }}
                >
                  <TableCell className="font-medium">
                    {s.name}
                    {/* Narrow screens hide the 状態 column, so the exceptional marks move under the name. */}
                    {(!s.active || s.mensMenu) && (
                      <div className="mt-1 flex flex-wrap items-center gap-1 sm:hidden">
                        {!s.active && <Badge variant="secondary">無効</Badge>}
                        {s.mensMenu && <Badge variant="outline">メンズ</Badge>}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{s.durationMinutes}分</TableCell>
                  <TableCell>
                    {s.priceLabel ?? <span className="text-muted-foreground">未設定</span>}
                    {s.priceAmount != null && (
                      <div className="text-xs text-muted-foreground">
                        {s.priceAmount.toLocaleString("ja-JP")}円
                        {s.comboPriceAmount != null && s.comboWithPrefix != null &&
                          `（${s.comboWithPrefix}と同時 ${s.comboPriceAmount.toLocaleString("ja-JP")}円）`}
                      </div>
                    )}
                  </TableCell>
                  <TableCell>
                    {storeNames.get(s.storeId) ?? s.storeId}
                  </TableCell>
                  {/* Hidden below sm; the name cell above carries the exceptional marks there. */}
                  <TableCell className="max-sm:hidden">
                    <div className="flex flex-wrap items-center gap-1">
                      <Badge variant={s.active ? "default" : "secondary"}>
                        {s.active ? "有効" : "無効"}
                      </Badge>
                      {s.mensMenu && <Badge variant="outline">メンズ</Badge>}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
    );
  }

  return (
    <div className="space-y-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">メニュー</h1>
        <div className="flex flex-wrap items-center gap-3">
          <StoreSelect stores={stores} value={selectedStoreId} onChange={selectStore} />
          <label className="flex min-h-11 cursor-pointer items-center gap-2 whitespace-nowrap text-sm">
            <input
              ref={showInactiveRef}
              type="checkbox"
              className="h-4 w-4 accent-primary"
              checked={showInactive}
              onChange={(e) => toggleShowInactive(e.target.checked)}
            />
            <span>無効のメニューも表示（{inactiveCount}件）</span>
          </label>
          {canManageMenus && (
            <Button onClick={() => setCreateOpen(true)}>+ 追加</Button>
          )}
        </div>
      </div>

      {/* 再取得の失敗では一覧を残したまま知らせる。置き換えると、開いた編集ダイアログの裏で再読み込みに届かない。 */}
      {isError && settingsData && <SettingsLoadError onRetry={() => { void refetch(); }} />}
      {/* フォーカスの無い checkbox は、名前が変わっても読み上げが知らせないので、結果をここで伝える。 */}
      <div role="status" className="sr-only">{toggleStatus}</div>
      {menuContent}

      <ServiceDetailPanel
        service={selectedService}
        stores={stores}
        services={allServices}
        canEdit={canEditSelected}
        onClose={() => setSelectedServiceId(null)}
        onCloseAutoFocus={handleCloseAutoFocus}
        onDeleted={(id) => {
          deletedIdRef.current = id;
        }}
      />

      {canManageMenus && (
        <ServiceCreateDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          stores={stores}
          defaultStoreId={selectedStoreId}
          services={allServices}
        />
      )}
    </div>
  );
}
