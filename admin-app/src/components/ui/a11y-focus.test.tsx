import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command, CommandItem, CommandList } from "./command";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";

// Every focusable element of the admin app keeps an outline in forced-colors mode:
// focus:outline-hidden draws none normally and, on the focused element only, a
// transparent one that forced colors paints, while outline-none removes it and the
// box-shadow focus ring disappears there too.
// The popover is a container, not a control, so it may drop its outline.
const appSources = import.meta.glob<string>("../../**/*.{ts,tsx}", { eager: true, query: "?raw", import: "default" });
const MAY_DROP_OUTLINE = new Set(["./popover.tsx"]);
// Comments may name the classes; only code counts ("https://" keeps its slashes).
const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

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

  it("keeps every focusable element's outline for forced colors (no outline-none)", () => {
    const sources = Object.entries(appSources).filter(([path]) => !path.includes(".test."));
    expect(sources.some(([path]) => path === "./button-variants.ts")).toBe(true);
    expect(sources.some(([path]) => path.startsWith("../../pages/"))).toBe(true);
    for (const [path, raw] of sources) {
      if (MAY_DROP_OUTLINE.has(path)) continue;
      const source = withoutComments(raw);
      expect(source, path).not.toMatch(/(?<![\w-])outline-none(?![\w-])/);
      // A bare outline-hidden paints the forced-colors outline on every row, focused
      // or not; it belongs only to the focused state.
      expect(source, path).not.toMatch(/(?<![\w:-])outline-hidden(?![\w-])/);
    }
  });
});
