import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command, CommandItem, CommandList } from "./command";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { Sheet, SheetContent, SheetTitle } from "./sheet";

// Every focusable element of the admin app keeps an outline in forced-colors mode:
// focus:outline-hidden draws none normally and, on the focused element only, a
// transparent one that forced colors paints, while outline-none removes it and the
// box-shadow focus ring disappears there too.
// Read as text, not imported: a ?raw import loads each source as a module, which
// coverage would then count.
const SRC = join(import.meta.dirname, "../..");
const appSources = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|\.d\.ts$/.test(file))
  .map((file) => [file.split(sep).join("/"), readFileSync(join(SRC, file), "utf8")] as const);
// Comments may name the classes; only code counts.
const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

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

  it("keeps every focusable element's outline for forced colors", () => {
    expect(appSources.some(([path]) => path === "components/ui/button-variants.ts")).toBe(true);
    expect(appSources.some(([path]) => path.startsWith("pages/"))).toBe(true);
    for (const [path, raw] of appSources) {
      const source = withoutComments(raw);
      // The popover is a container, not a control, so it may drop its outline.
      if (path !== "components/ui/popover.tsx") expect(source, path).not.toMatch(/(?<![\w-])outline-none(?![\w-])/);
      // Any other outline-hidden (bare, or behind another variant) paints the
      // forced-colors outline whenever it applies, focused or not.
      for (const [token, variants] of source.matchAll(/(?<![\w-])((?:[\w[\]=&.-]+:)*)outline-hidden(?![\w-])/g)) {
        expect(["focus:", "focus-visible:"], `${path}: ${token}`).toContain(variants);
      }
    }
  });
});
