import { useLayoutEffect, useMemo, useReducer } from "react";
import { remember, stored } from "./workspaceUI";
import type { Row } from "./shared";

export function projectPaperKey(library: string, owner: string, slot: string, work: string) {
  return "atlas-project-paper:" + library + ":" + owner + ":" + slot + ":" + work;
}

// A trackpad can publish 120 positions per second. Keep the live position
// synchronous for navigation and chat, but batch the localStorage writes.
export function usePositionWriter() {
  const writer = useMemo(() => {
    const pending = new Map<string, Row>();
    let timer = 0;
    function flush() {
      clearTimeout(timer);
      timer = 0;
      pending.forEach((value, key) => remember(key, value));
      pending.clear();
    }
    return {
      flush,
      save(key: string, value: Row) {
        pending.set(key, value);
        if (!timer) timer = window.setTimeout(flush, 150);
      },
      read(key: string, fallback: Row | null) {
        return pending.get(key) ?? stored(key, fallback);
      },
    };
  }, []);
  useLayoutEffect(() => {
    window.addEventListener("pagehide", writer.flush);
    document.addEventListener("visibilitychange", writer.flush);
    return () => {
      window.removeEventListener("pagehide", writer.flush);
      document.removeEventListener("visibilitychange", writer.flush);
      writer.flush();
    };
  }, [writer]);
  return writer;
}

// Only the page, navigation indicators and the set of mounted sheets
// require a React update. The browser handles movement within those sheets.
export function useReaderPosition(storage?: string) {
  const writer = usePositionWriter();
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const position = useMemo(() => {
    let value: Row = storage ? writer.read(storage, {}) ?? {} : {};
    return {
      getPos: () => value,
      setPos(patch: Row, quiet = false) {
        value = { ...value, ...patch };
        if (storage) writer.save(storage, value);
        if (!quiet) redraw();
      },
    };
  }, [storage, writer]);
  return position;
}
