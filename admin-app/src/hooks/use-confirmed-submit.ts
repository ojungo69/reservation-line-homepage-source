import { useEffect, useRef, type KeyboardEvent } from "react";

/** A held Enter repeats on whatever takes focus next; only a new press may act there (INT-12-14). */
export function ignoreHeldEnter(event: KeyboardEvent) {
  if (event.repeat && event.key === "Enter") event.preventDefault();
}

/**
 * The submit button of a form whose save the new calendar checks and confirms over it.
 * waiting: that check or its confirmation is under way. When it ends and the form stays open
 * (a confirmation closed without a result, a time or length to choose again), focus comes back
 * here (INT-12-03): a Radix dialog opened without a trigger returns it nowhere, and a disabled
 * button loses it. An effect runs after the closed dialog has released its focus trap.
 */
export function useConfirmedSubmit(waiting: boolean) {
  const ref = useRef<HTMLButtonElement>(null);
  const wasWaiting = useRef(waiting);
  useEffect(() => {
    if (wasWaiting.current && !waiting) ref.current?.focus();
    wasWaiting.current = waiting;
  }, [waiting]);
  return { ref, onKeyDown: ignoreHeldEnter };
}
