import React, { useLayoutEffect, useRef, useState } from "react";
import type { EditorView } from "@uiw/react-codemirror";
import { historyField } from "@codemirror/commands";
import ResearchCodeEditor from "./ResearchCodeEditor";

type EditorProps = React.ComponentProps<typeof ResearchCodeEditor>;
type Props = EditorProps & {
  index: number;
  count: number;
  current: boolean;
  nearby?: boolean;
};
const fields = { history: historyField };

// One observer per scrolling sheet. Keep text and outputs searchable while
// deferring editors and action controls outside the overscan window.
type Listener = (visible: boolean) => void;
const sheets = new WeakMap<
  Element,
  {
    observer: IntersectionObserver;
    listeners: Map<Element, Listener>;
  }
>();

function observe(node: Element, listener: Listener) {
  const root = node.closest(".rs-science-notebook,.rs-vscode-notebook");
  if (!root || !window.IntersectionObserver) {
    listener(true);
    return;
  }
  let sheet = sheets.get(root);
  if (!sheet) {
    const listeners = new Map<Element, Listener>();
    const observer = new IntersectionObserver(
      (changes) => {
        for (const change of changes)
          listeners.get(change.target)?.(change.isIntersecting);
      },
      { root, rootMargin: "260px 0px" },
    );
    sheet = { observer, listeners };
    sheets.set(root, sheet);
  }
  const { listeners, observer } = sheet;
  listeners.set(node, listener);
  observer.observe(node);
  return () => {
    observer.unobserve(node);
    listeners.delete(node);
    if (!listeners.size) {
      observer.disconnect();
      sheets.delete(root);
    }
  };
}

export function NotebookRow({
  index,
  count,
  current,
  children,
}: {
  index: number;
  count: number;
  current: boolean;
  children: (
    near: boolean,
    ref: React.RefObject<HTMLElement | null>,
    unseen: boolean,
  ) => React.ReactNode;
}) {
  const host = useRef<HTMLElement>(null);
  const [near, setNear] = useState(index < 5);
  const defer = count > 24;
  const visible = !defer || current || near;
  const visited = useRef(false);
  useLayoutEffect(() => {
    if (visible) visited.current = true;
  }, [visible]);
  useLayoutEffect(() => {
    if (defer && host.current) return observe(host.current, setNear);
  }, [defer]);
  // Once a cell has had a live editor it must retain its history owner.
  return children(visible, host, !visible && !visited.current);
}

export function cellText(value: string) {
  return value + (value.endsWith("\n") || !value ? "\u200b" : "");
}

export default function CellCodeEditor({
  count,
  current,
  index,
  nearby,
  ...props
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const snapshot = useRef<EditorProps["initialState"]>(undefined);
  const [near, setNear] = useState(index < 5);
  const [focused, setFocused] = useState(false);
  const defer = nearby === undefined && count > 24;
  const loaded = (nearby ?? (!defer || near)) || current || focused;
  useLayoutEffect(() => {
    if (defer && host.current) return observe(host.current, setNear);
  }, [defer]);
  useLayoutEffect(() => {
    if (!loaded) return;
    return () => {
      const editor = view.current;
      view.current = null;
      if (!editor) return;
      // Preserve editing history without retaining a detached view, its DOM
      // or callbacks that point back into the entire notebook.
      snapshot.current = { json: editor.state.toJSON(fields), fields };
    };
  }, [loaded]);

  // CodeMirror ignores resizes immediately after creation. Themed cells
  // can change font size in that window, leaving the caret at the old height.
  useLayoutEffect(() => {
    const editor = view.current;
    if (!focused || !editor || !window.ResizeObserver) return;
    const observer = new ResizeObserver(() => editor.requestMeasure());
    observer.observe(editor.contentDOM);
    return () => observer.disconnect();
  }, [focused, loaded]);

  return (
    <div
      ref={host}
      className="rs-cell-source"
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={() => setFocused(false)}
    >
      {loaded ? (
        <ResearchCodeEditor
          {...props}
          initialState={
            snapshot.current?.json.doc === props.value
              ? snapshot.current
              : undefined
          }
          onReady={(editor) => {
            view.current = editor;
            snapshot.current = undefined;
            if (focused && !editor.hasFocus) editor.focus();
            props.onReady?.(editor);
          }}
        />
      ) : (
        <div
          className="rs-cell-text"
          tabIndex={0}
          aria-label={props.label}
          onPointerDown={() => setFocused(true)}
        >
          {cellText(props.value)}
        </div>
      )}
    </div>
  );
}
