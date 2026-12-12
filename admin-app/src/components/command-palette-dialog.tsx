import { useEffect, useRef } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "@/hooks/use-auth";
import { NAV_ITEMS } from "@/lib/nav-items";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";

type Props = {
  onOpenChange: (open: boolean) => void;
};

export default function CommandPaletteDialog({ onOpenChange }: Readonly<Props>) {
  const navigate = useNavigate();
  const { isPrivileged } = useAuth();
  const visiblePages = NAV_ITEMS.filter((p) => !p.privileged || isPrivileged);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    const dialog = input.closest('[role="dialog"]');
    const active = document.activeElement;
    // Radix places initial focus on the Close button or dialog shell while Suspense loads.
    if (
      dialog &&
      (active === null ||
        active === document.body ||
        active === dialog ||
        active === dialog.lastElementChild ||
        (dialog.contains(active) && active.closest("button")?.textContent?.trim() === "閉じる"))
    ) {
      input.focus();
    }
  }, []);

  const goTo = (path: string) => {
    navigate(path);
    onOpenChange(false);
  };

  return (
    <Command className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:text-muted-foreground [&_[cmdk-group]:not([hidden])_~[cmdk-group]]:pt-0 [&_[cmdk-group]]:px-2 [&_[cmdk-input-wrapper]_svg]:h-5 [&_[cmdk-input-wrapper]_svg]:w-5 [&_[cmdk-input]]:h-12 [&_[cmdk-item]]:px-2 [&_[cmdk-item]]:py-3 [&_[cmdk-item]_svg]:h-5 [&_[cmdk-item]_svg]:w-5">
      <CommandInput ref={inputRef} placeholder="ページへ移動..." />
      <CommandList>
        <CommandEmpty>該当するページがありません</CommandEmpty>
        <CommandGroup heading="ページ">
          {visiblePages.map((page) => {
            const Icon = page.icon;
            return (
              <CommandItem
                key={page.path}
                value={`${page.label} ${page.keywords}`}
                onSelect={() => goTo(page.path)}
              >
                <Icon className="mr-2 size-4" aria-hidden="true" />
                {page.label}
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandList>
    </Command>
  );
}
