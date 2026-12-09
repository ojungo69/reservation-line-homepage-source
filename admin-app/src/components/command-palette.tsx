import { lazy, Suspense, useEffect } from "react";
import { LazyPanelBoundary } from "@/components/error-boundary";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

const CommandPaletteDialog = lazy(() => import("./command-palette-dialog"));

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function CommandPalette({ open, onOpenChange }: Readonly<Props>) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.repeat && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [open, onOpenChange]);

  if (!open) return null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="overflow-hidden p-0">
        <DialogTitle className="sr-only">ページ移動</DialogTitle>
        <LazyPanelBoundary onClose={() => onOpenChange(false)}>
          <Suspense fallback={<div className="p-4 text-sm text-muted-foreground">読み込み中…</div>}>
            <CommandPaletteDialog onOpenChange={onOpenChange} />
          </Suspense>
        </LazyPanelBoundary>
      </DialogContent>
    </Dialog>
  );
}
