import { useLayoutEffect, useRef } from "react";

/**
 * Keeps focus on the page when a field that has it disappears (a resource choice
 * whose settings changed mid-input leaves one resource, so the field goes): the
 * browser would drop focus to the page body. Spread the result on the field's
 * control; `next` finds where focus goes instead (the next input or the action).
 */
export function useFieldGoneFocus(present: boolean, next: () => HTMLElement | null) {
  const focused = useRef(false);
  const nextRef = useRef(next);
  nextRef.current = next;
  useLayoutEffect(() => {
    if (present) return;
    const lost = focused.current && (!document.activeElement || document.activeElement === document.body);
    focused.current = false;
    // After this keystroke's own text input, so a type-ahead letter does not land in the next field.
    const timer = lost ? setTimeout(() => nextRef.current()?.focus(), 0) : undefined;
    return () => clearTimeout(timer);
  }, [present]);
  return {
    onFocus: () => {
      focused.current = true;
    },
    onBlur: () => {
      focused.current = false;
    },
  };
}
