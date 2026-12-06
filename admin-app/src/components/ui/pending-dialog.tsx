import type { ReactNode, RefObject } from "react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

type PendingDialogProps = {
  open: boolean;
  pending: boolean;
  onClose: () => void;
  // Where focus goes on close, for a dialog opened without a Radix trigger (it restores nothing then).
  returnFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  children: ReactNode;
};

export function PendingDialog({
  open,
  pending,
  onClose,
  returnFocusRef,
  className,
  children,
}: Readonly<PendingDialogProps>) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !pending) onClose();
      }}
    >
      <DialogContent
        className={cn("max-w-md", className)}
        onCloseAutoFocus={(event) => {
          if (!returnFocusRef?.current) return;
          event.preventDefault();
          returnFocusRef.current.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}
