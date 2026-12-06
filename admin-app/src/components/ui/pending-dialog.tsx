import type { ReactNode } from "react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

type PendingDialogProps = {
  open: boolean;
  pending: boolean;
  onClose: () => void;
  className?: string;
  children: ReactNode;
};

export function PendingDialog({
  open,
  pending,
  onClose,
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
