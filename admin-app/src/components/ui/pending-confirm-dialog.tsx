import type { ComponentProps, KeyboardEventHandler, ReactNode, RefObject } from "react";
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

type PendingConfirmDialogProps = {
  open: boolean;
  pending: boolean;
  title: ReactNode;
  description: ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  material?: ComponentProps<typeof AlertDialogContent>["material"];
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  // Where focus goes on close, for a dialog with no trigger: a press that does not
  // focus its button leaves nothing for the dialog to restore, so focus fell to the page.
  returnFocusRef?: RefObject<HTMLElement | null>;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
};

export function PendingConfirmDialog({
  open,
  pending,
  title,
  description,
  confirmLabel,
  pendingLabel = "処理中...",
  cancelLabel = "キャンセル",
  destructive = false,
  material,
  onKeyDown,
  returnFocusRef,
  onOpenChange,
  onConfirm,
}: Readonly<PendingConfirmDialogProps>) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && pending) return;
        onOpenChange(nextOpen);
      }}
    >
      <AlertDialogContent
        material={material}
        onKeyDown={onKeyDown}
        onCloseAutoFocus={(event) => {
          const el = returnFocusRef?.current;
          if (!el || !el.isConnected || ("disabled" in el && (el as HTMLButtonElement).disabled)) return;
          event.preventDefault();
          el.focus();
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(event) => {
              event.preventDefault();
              onConfirm();
            }}
            disabled={pending}
            className={
              destructive
                ? "bg-destructive text-destructive-foreground hover:bg-destructive/90"
                : undefined
            }
          >
            {pending ? pendingLabel : confirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
