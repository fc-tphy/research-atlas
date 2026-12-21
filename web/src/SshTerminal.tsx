import React, { useLayoutEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { Row } from "./shared";

export default function SshTerminal({
  handle,
  initial,
  send,
}: {
  handle: React.MutableRefObject<{ write: (s: string) => void } | null>;
  initial: string;
  send: (data: Row) => Promise<unknown>;
}) {
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef({ initial, send });
  latest.current = { initial, send };
  useLayoutEffect(() => {
    const element = host.current;
    const terminal = new Terminal({
      fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.22,
      scrollback: 3000,
      cursorBlink: true,
    });
    const colors = () => {
      const style = getComputedStyle(element);
      terminal.options.theme = {
        background: style.backgroundColor,
        foreground: style.color,
        cursor: style.color,
        selectionBackground: "rgba(102, 151, 201, 0.42)",
      };
    };
    colors();
    const theme = new MutationObserver(colors);
    theme.observe(document.documentElement, { attributes:true });
    theme.observe(document.body, { attributes:true });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    terminal.write(latest.current.initial);
    handle.current = terminal;
    let queue = Promise.resolve<unknown>(undefined);
    const dispatch = (v: Row) => {
      queue = queue.then(() => latest.current.send(v));
    };
    terminal.onData((data) => {
      // Bound a paste without splitting surrogate pairs.
      for (let at = 0; at < data.length;) {
        let end = Math.min(data.length, at + 16384);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
        dispatch({ data: data.slice(at, end) });
        at = end;
      }
    });
    terminal.onResize(({ rows, cols }) => dispatch({ rows, cols }));
    const resize = new ResizeObserver(() => {
      if (element.clientWidth && element.clientHeight) fit.fit();
    });
    resize.observe(element);
    if (element.clientWidth && element.clientHeight) { fit.fit(); terminal.focus(); }
    return () => {
      theme.disconnect();
      resize.disconnect();
      handle.current = null;
      terminal.dispose();
    };
  }, []);
  return <div className="ssh-terminal" ref={host} />;
}
