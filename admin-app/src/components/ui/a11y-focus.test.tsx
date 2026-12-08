import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command, CommandItem, CommandList } from "./command";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";

// Spec 008 T017: shared UI accessibility fixes for high contrast & forced-colors.
describe("shared UI accessibility focus & selection styles (T017)", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  });

  it("CommandItem gives selected rows an inset outline using --color-ring", () => {
    render(
      <Command>
        <CommandList>
          <CommandItem data-selected="true">予約一覧</CommandItem>
        </CommandList>
      </Command>,
    );
    const classes = screen.getByRole("option", { name: "予約一覧" }).className.split(/\s+/);
    expect(classes).toContain("data-[selected=true]:outline-solid");
    expect(classes).toContain("data-[selected=true]:outline-2");
    expect(classes).toContain("data-[selected=true]:-outline-offset-2");
    expect(classes).toContain("data-[selected=true]:outline-ring");
  });

  it("DialogContent close button uses outline-hidden instead of outline-none for forced-colors", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>テスト</DialogTitle>
        </DialogContent>
      </Dialog>,
    );
    const classes = screen.getByRole("button", { name: "閉じる" }).className.split(/\s+/);
    expect(classes).toContain("focus:outline-hidden");
    expect(classes).not.toContain("focus:outline-none");
  });

  it("SheetContent close button uses outline-hidden instead of outline-none for forced-colors", () => {
    render(
      <Sheet open>
        <SheetContent>
          <SheetTitle>テスト</SheetTitle>
        </SheetContent>
      </Sheet>,
    );
    const classes = screen.getByRole("button", { name: "閉じる" }).className.split(/\s+/);
    expect(classes).toContain("focus:outline-hidden");
    expect(classes).not.toContain("focus:outline-none");
  });
});
