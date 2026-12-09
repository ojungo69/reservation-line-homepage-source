import { Component, type ErrorInfo, type KeyboardEventHandler, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";

/** Right-side Sheet placeholder shared by lazy loading and inline error fallbacks. */
export function PanelSheetShell({
  title,
  message,
  onClose,
  onKeyDown,
  children,
}: Readonly<{
  title: string;
  message?: string;
  onClose?: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children?: ReactNode;
}>) {
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose?.(); }}>
      <SheetContent side="right" className="w-full sm:max-w-md" aria-describedby={undefined} onKeyDown={onKeyDown}>
        <SheetTitle>{title}</SheetTitle>
        {message && <p className="mt-4 text-sm text-muted-foreground">{message}</p>}
        {children}
      </SheetContent>
    </Sheet>
  );
}

export const CHUNK_RELOAD_FLAG = "admin-app:chunk-reload";

function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message ?? "";
  return (
    error.name === "ChunkLoadError" ||
    message.includes("Failed to fetch dynamically imported module") ||
    message.includes("Importing a module script failed") ||
    message.includes("error loading dynamically imported module") ||
    message.includes("Loading chunk")
  );
}

/**
 * Triggers a one-shot reload after a stale-deploy route import failure.
 * Uses sessionStorage so an endless reload loop cannot start.
 */
function tryOneShotChunkReload(): boolean {
  try {
    if (sessionStorage.getItem(CHUNK_RELOAD_FLAG) !== "1") {
      sessionStorage.setItem(CHUNK_RELOAD_FLAG, "1");
      window.location.reload();
      return true;
    }
  } catch {
    // sessionStorage 不可（プライベートモード等）なら手動リロードに委ねる。
  }
  return false;
}

type ErrorBoundaryProps = {
  children: ReactNode;
};

type ErrorBoundaryState = {
  hasError: boolean;
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, _info: ErrorInfo): void {
    // 古いチャンクを掴んだままのデプロイ後リロードを 1 回だけ自動で復旧させる。
    // sessionStorage のフラグでリロードループを防ぐ。
    if (isChunkLoadError(error)) {
      tryOneShotChunkReload();
    }
  }

  handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center p-4">
          <Card className="w-full max-w-md space-y-4 p-6 text-center">
            <h1 className="text-lg font-semibold">問題が発生しました</h1>
            <p className="text-sm text-muted-foreground">
              画面の読み込み中にエラーが発生しました。お手数ですが再読み込みしてください。
            </p>
            <Button onClick={this.handleReload}>再読み込み</Button>
          </Card>
        </div>
      );
    }
    return this.props.children;
  }
}

type LazyPanelBoundaryProps = {
  children: ReactNode;
  onClose: () => void;
  inSheet?: boolean;
};

type LazyPanelBoundaryState = {
  hasError: boolean;
};

/** Localizes lazy dialog/sheet chunk load failures so unsaved page edits stay intact. */
export class LazyPanelBoundary extends Component<LazyPanelBoundaryProps, LazyPanelBoundaryState> {
  state: LazyPanelBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LazyPanelBoundaryState {
    return { hasError: true };
  }

  handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const body = (
      <div className="space-y-3 p-4 text-sm">
        <p className="text-muted-foreground">
          画面の読み込みに失敗しました。未保存の入力内容を控えてから、ページを再読み込みしてください。
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={this.handleReload}>
            ページを再読み込み
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={this.props.onClose}>
            閉じる
          </Button>
        </div>
      </div>
    );
    if (this.props.inSheet) {
      return (
        <PanelSheetShell title="読み込みエラー" onClose={this.props.onClose}>
          {body}
        </PanelSheetShell>
      );
    }
    return body;
  }
}
