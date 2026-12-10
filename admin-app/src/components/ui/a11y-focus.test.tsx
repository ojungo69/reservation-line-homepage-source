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
// shortcut: a "/*" inside a string hides code up to the next "*/", and a trailing
// "// …" comment is scanned; parse the source if either ever appears.
const withoutComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
// Each class token that would drop the focus outline in forced colors or paint it
// while unfocused: any outline-none, and any outline-hidden that is not exactly
// focus: or focus-visible: (bare, md:, hover:, group-hover/focus:, ...).
const outlineProblems = (source: string) => [
  ...(source.match(/[^\s"'`]*outline-none[^\s"'`]*/g) ?? []),
  ...(source.match(/[^\s"'`]*outline-hidden[^\s"'`]*/g) ?? []).filter(
    (token) => token !== "focus:outline-hidden" && token !== "focus-visible:outline-hidden",
  ),
];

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

  it("flags outlines that forced colors would drop or paint while unfocused", () => {
    expect(outlineProblems('cn("ring-2 focus:outline-hidden", `focus-visible:outline-hidden`)')).toEqual([]);
    expect(
      outlineProblems(
        '"outline-none focus-visible:outline-none outline-hidden md:outline-hidden hover:outline-hidden group-hover/focus:outline-hidden"',
      ),
    ).toEqual([
      "outline-none",
      "focus-visible:outline-none",
      "outline-hidden",
      "md:outline-hidden",
      "hover:outline-hidden",
      "group-hover/focus:outline-hidden",
    ]);
  });

  it("keeps every focusable element's outline for forced colors", () => {
    expect(appSources.some(([path]) => path === "components/ui/button-variants.ts")).toBe(true);
    expect(appSources.some(([path]) => path.startsWith("pages/"))).toBe(true);
    for (const [path, raw] of appSources) {
      const problems = outlineProblems(withoutComments(raw));
      // The popover is a container, not a control, so it may drop its outline.
      const allowed = path === "components/ui/popover.tsx" ? ["outline-none"] : [];
      expect(problems.filter((token) => !allowed.includes(token)), path).toEqual([]);
    }
  });
});
