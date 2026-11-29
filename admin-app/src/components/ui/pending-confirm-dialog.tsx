import type { ComponentProps, KeyboardEventHandler, ReactNode } from "react";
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
      <AlertDialogContent material={material} onKeyDown={onKeyDown}>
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
