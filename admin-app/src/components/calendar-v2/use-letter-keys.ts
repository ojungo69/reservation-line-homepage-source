import { useEffect, useEffectEvent, useState } from "react";

const STORAGE_KEY = "admin-calendar-letter-keys";

export type LetterKey = "c" | "d" | "m" | "t" | "w" | "/";
const LETTER = /^([cdmtw]|\/)$/i;

// Where the focused part takes keys itself: typing, a form, a dialog, a menu or a list (INT-12-08, INT-12-10).
// A checkbox or radio takes no text, so the switch that was just clicked leaves the keys to the page.
const OWNS_KEYS = "input:not([type=checkbox], [type=radio]), textarea, select, form, [contenteditable], [role=textbox], [role=combobox], [role=listbox], [role=menu], [role=dialog], [role=alertdialog]";

// A blocked store (a private window, cleared site data) reads as off, the default (INT-12-09).
function savedOn() {
  try {
    return localStorage.getItem(STORAGE_KEY) === "on";
  } catch {
    return false;
  }
}

/**
 * The calendar's letter keys (INT-12-16〜20), off until turned on, per device like the view
 * (useCalendarView). Mounted with the calendar page only, so a key acts on it alone, and not
 * while the focused part takes keys itself, during an IME conversion, or with Ctrl, Cmd or Alt
 * held (INT-12-10). Shift+/ is the "?" key, not this one. A held key acts once: its repeats may reach the page after what took the
 * first press has closed (INT-12-14). Escape is not one of them (useDirectManipulation).
 */
export function useLetterKeys(onKey: (key: LetterKey) => void) {
  const [on, setOn] = useState(savedOn);
  const handle = useEffectEvent((event: KeyboardEvent) => {
    const { key, target } = event;
    if (!LETTER.test(key) || event.repeat || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && key === "/") || (target instanceof Element && target.closest(OWNS_KEYS))) return;
    event.preventDefault();
    onKey(key.toLowerCase() as LetterKey);
  });
  useEffect(() => {
    if (!on) return;
    const onKeyDown = (event: KeyboardEvent) => handle(event);
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [on]);
  const choose = (next: boolean) => {
    setOn(next);
    try {
      localStorage.setItem(STORAGE_KEY, next ? "on" : "off");
    } catch {
      // The choice still applies to this visit.
    }
  };
  return [on, choose] as const;
}
