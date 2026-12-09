import { useLayoutEffect, useRef, type FocusEvent } from "react";

/**
 * Keeps focus on the page when a field that has it disappears (a resource choice
 * whose settings changed mid-input leaves one resource, so the field goes): the
 * browser would drop focus to the page body. Spread the result on the field's
 * control; `next` finds where focus goes instead (the next input or the action).
 */
const isFocusLost = (): boolean => {
  const active = document.activeElement;
  return !active || active === document.body || active.matches('[role="dialog"], [role="alertdialog"]');
};

export function useFieldGoneFocus(present: boolean, next: () => HTMLElement | null) {
  const focused = useRef(false);
  const clearTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const nextRef = useRef(next);
  nextRef.current = next;
  useLayoutEffect(() => () => clearTimeout(clearTimer.current), []);
  useLayoutEffect(() => {
    if (present) return;
    const lost = focused.current && isFocusLost();
    focused.current = false;
    // After this keystroke's own text input, so a type-ahead letter does not land in the next field.
    const timer = lost
      ? setTimeout(() => {
          if (!isFocusLost()) return;
          nextRef.current()?.focus();
        }, 0)
      : undefined;
    return () => clearTimeout(timer);
  }, [present]);
  return {
    onFocus: () => {
      clearTimeout(clearTimer.current);
      focused.current = true;
    },
    onBlur: (event: FocusEvent) => {
      // Focus going into the control's own open menu (a portalled listbox) still counts.
      const to = event.relatedTarget;
      if (to instanceof Element && to.closest('[role="listbox"]')) return;
      // Some browsers fire blur as a focused element is removed, before the layout effect
      // above looks at it; clearing a tick later keeps that case recoverable.
      clearTimer.current = setTimeout(() => {
        focused.current = false;
      }, 0);
    },
  };
}
