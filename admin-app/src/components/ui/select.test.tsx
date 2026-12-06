import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "./select";

const missingMethods = {
  hasPointerCapture: () => false,
  releasePointerCapture: vi.fn(),
  scrollIntoView: vi.fn(),
};

beforeEach(() => {
  for (const [key, value] of Object.entries(missingMethods)) {
    Object.defineProperty(HTMLElement.prototype, key, { configurable: true, value });
  }
});

afterEach(() => {
  for (const key of Object.keys(missingMethods)) Reflect.deleteProperty(HTMLElement.prototype, key);
});

it("names the group and skips its label during arrow and typeahead navigation", async () => {
  const user = userEvent.setup();
  render(
    <Select defaultValue="all">
      <SelectTrigger aria-label="メニュー"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All</SelectItem>
        <SelectGroup>
          <SelectLabel className="truncate">Z店舗</SelectLabel>
          <SelectItem value="first">First</SelectItem>
          <SelectItem value="second">Second</SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>,
  );
  await user.click(screen.getByRole("combobox", { name: "メニュー" }));
  const label = screen.getByText("Z店舗");
  expect(screen.getByRole("group", { name: "Z店舗" }).contains(label)).toBe(true);
  expect([...label.classList]).toEqual(["py-1.5", "pl-8", "pr-2", "text-xs", "font-medium", "text-muted-foreground", "truncate"]);
  expect(screen.getAllByRole("option")).toHaveLength(3);
  const all = screen.getByRole("option", { name: "All" });
  const first = screen.getByRole("option", { name: "First" });
  expect([...first.classList]).toEqual(expect.arrayContaining(["min-h-11", "pl-8", "text-sm"]));
  await waitFor(() => expect(document.activeElement).toBe(all));
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(document.activeElement).toBe(first));
  await user.keyboard("z");
  expect(first.hasAttribute("data-highlighted")).toBe(true);
  expect(label.hasAttribute("data-highlighted")).toBe(false);
});

it("finds an option by its initial when a group has a label", async () => {
  const user = userEvent.setup();
  render(
    <Select defaultValue="all">
      <SelectTrigger aria-label="メニュー"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">All</SelectItem>
        <SelectGroup>
          <SelectLabel>Z店舗</SelectLabel>
          <SelectItem value="second">Second</SelectItem>
        </SelectGroup>
      </SelectContent>
    </Select>,
  );
  await user.click(screen.getByRole("combobox", { name: "メニュー" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("option", { name: "All" })));
  await user.keyboard("s");
  await waitFor(() => expect(screen.getByRole("option", { name: "Second" }).hasAttribute("data-highlighted")).toBe(true));
});
