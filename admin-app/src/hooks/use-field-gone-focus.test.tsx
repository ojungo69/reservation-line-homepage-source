import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useFieldGoneFocus } from "./use-field-gone-focus";

function Form({ present, menuOpen = false }: Readonly<{ present: boolean; menuOpen?: boolean }>) {
  const focus = useFieldGoneFocus(present, () => document.getElementById("next"));
  return (
    <>
      {present && <button type="button" id="ctl" {...focus}>one</button>}
      {present && menuOpen && <div role="listbox"><div role="option" tabIndex={-1} id="item">item</div></div>}
      <input id="next" />
    </>
  );
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("useFieldGoneFocus", () => {
  it("moves focus on when the focused field goes", async () => {
    const { container, rerender } = render(<Form present />);
    container.querySelector<HTMLElement>("#ctl")?.focus();
    rerender(<Form present={false} />);
    await tick();
    expect(document.activeElement).toBe(container.querySelector("#next"));
  });

  it("still moves focus when the browser fires blur as the field is removed", async () => {
    const { container, rerender } = render(<Form present />);
    const ctl = container.querySelector<HTMLElement>("#ctl") as HTMLElement;
    ctl.focus();
    fireEvent.blur(ctl);
    rerender(<Form present={false} />);
    await tick();
    expect(document.activeElement).toBe(container.querySelector("#next"));
  });

  it("still moves focus when focus was inside the field's open menu", async () => {
    const { container, rerender } = render(<Form present menuOpen />);
    container.querySelector<HTMLElement>("#ctl")?.focus();
    const item = container.querySelector<HTMLElement>("#item") as HTMLElement;
    item.focus();
    fireEvent.blur(container.querySelector("#ctl") as HTMLElement, { relatedTarget: item });
    rerender(<Form present={false} />);
    await tick();
    expect(document.activeElement).toBe(container.querySelector("#next"));
  });

  it("leaves focus alone when it moved to another element", async () => {
    const { container, rerender } = render(<Form present />);
    container.querySelector<HTMLElement>("#ctl")?.focus();
    const next = container.querySelector<HTMLElement>("#next") as HTMLElement;
    next.focus();
    rerender(<Form present={false} />);
    await tick();
    expect(document.activeElement).toBe(next);
  });
});
