import { useEffect, useRef } from "react";

/** Global event used by the reader toolbar and the active viewer. */
const READER_COMMAND_EVENT = "oneomi:reader-command";

/** Commands understood by one or more reader surfaces. */
type ReaderCommand = "search" | "outline" | "thumbs";

function isReaderCommand(value: unknown): value is ReaderCommand {
  return value === "search" || value === "outline" || value === "thumbs";
}

export function dispatchReaderCommand(command: ReaderCommand): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new window.CustomEvent(READER_COMMAND_EVENT, { detail: command }));
}

/**
 * Subscribe a reader surface to toolbar commands.
 *
 * The callback lives in a ref so a render that changes local viewer state does
 * not repeatedly install a window listener. `enabled` is the ownership gate
 * for split views: only the primary surface consumes global commands.
 */
export function useReaderCommand(enabled: boolean, onCommand: (command: ReaderCommand) => void): void {
  const callbackRef = useRef(onCommand);
  callbackRef.current = onCommand;

  useEffect(() => {
    if (!enabled) return;
    const handle = (event: Event) => {
      const command = (event as CustomEvent<unknown>).detail;
      if (isReaderCommand(command)) callbackRef.current(command);
    };
    window.addEventListener(READER_COMMAND_EVENT, handle);
    return () => window.removeEventListener(READER_COMMAND_EVENT, handle);
  }, [enabled]);
}

/** 分页阅读器的查找控件常驻工具栏。 */
export function useReaderSearchField(enabled: boolean) {
  const field = useRef<HTMLInputElement>(null);
  useReaderCommand(enabled, command => {
    if (command === "search") field.current?.focus();
  });
  return field;
}
