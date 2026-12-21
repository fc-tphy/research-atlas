import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  CaseSensitive,
  ChevronRight,
  X,
} from "lucide-react";
import { ConfirmAction } from "./WritingActions";
import { panePath } from "./writingLayout";
import { occurrences, pathFor, tr } from "./writingUtils";

export type FileMatches = {
  starts: number[];
  length: number;
  index: number;
};
type Search = {
  slot: string;
  id: string;
  query: string;
  offset: number;
  matchCase: boolean;
};

export function useFileFind(
  layout,
  manuscript,
  positionFor,
  viewRef,
  editText,
) {
  const [search, setSearch] = useState<Search>(null);
  const input = useRef<HTMLInputElement>(null);
  const pane = search && layout.panes.find((p) => p.id === search.slot);
  const name =
    pane && panePath(layout, pane) === search.id && manuscript
      ? pathFor(manuscript, search.id)
      : undefined;
  const text = name ? manuscript.texts[name] : undefined;
  const query = search?.query;
  const matchCase = search?.matchCase;
  const starts = useMemo(
    () => (text === undefined ? [] : occurrences(text, query, matchCase)),
    [text, query, matchCase],
  );
  const matches = useMemo<FileMatches>(() => {
    if (!starts.length) return null;
    const index = starts.findIndex((at) => at >= search.offset);
    return { starts, length: query.length, index: index < 0 ? 0 : index };
  }, [starts, query, search?.offset]);

  // Keep a search attached to its own view, including when two panes show the same file.
  useEffect(() => {
    if (search && text === undefined) setSearch(null);
  }, [search, text]);
  useLayoutEffect(() => {
    if (name) {
      input.current?.focus();
      input.current?.select();
    }
  }, [name, search?.slot]);

  function open(id: string, slot: string) {
    const file = pathFor(manuscript, id);
    const value = manuscript.texts[file];
    if (value === undefined) return;
    const { start, end } = positionFor(id, slot);
    const selected = end - start <= 150 ? value.slice(start, end) : "";
    const current = search?.id === id && search.slot === slot;
    const seed =
      selected && !selected.includes("\n") ? selected : current ? query : "";
    setSearch({
      slot,
      id,
      query: seed,
      offset: start,
      matchCase: current && matchCase,
    });
    if (current) {
      input.current?.focus();
      input.current?.select();
    }
  }
  function close() {
    setSearch(null);
    if (!search) return;
    const view = viewRef(search.slot).current;
    if (view?.dom?.isConnected) view.focus();
  }
  function move(delta: number) {
    if (!matches) return;
    const i = (matches.index + delta + starts.length) % starts.length;
    setSearch({ ...search, offset: starts[i] });
  }
  function replace(replacement: string, all: boolean) {
    if (!matches || !name) return;
    const at = starts[matches.index];
    const changes = (all ? starts : [at]).map((from) => ({
      from,
      to: from + query.length,
      insert: replacement,
    }));
    const view = viewRef(search.slot).current;
    if (view?.dom?.isConnected) {
      if (view.state.doc.toString() !== text) return;
      view.dispatch({ changes, userEvent: "input.replace" });
    } else {
      const chunks: string[] = [];
      let pos = 0;
      for (const change of changes) {
        chunks.push(text.slice(pos, change.from), replacement);
        pos = change.to;
      }
      editText(name, chunks.join("") + text.slice(pos), "replace");
    }
    setSearch({ ...search, offset: all ? 0 : at + replacement.length });
  }
  const bar = name && (
    <FindBar
      key={search.slot + search.id}
      {...{ input, name, search, matches, setSearch, close, move, replace }}
    />
  );
  return {
    slot: name ? search.slot : null,
    matches,
    bar,
    open,
    close,
    dismiss: () => setSearch(null),
  };
}

function FindBar({
  input,
  name,
  search,
  matches,
  setSearch,
  close,
  move,
  replace,
}) {
  const [expanded, expand] = useState(false);
  const [replacement, change] = useState("");
  const label = tr("Find in file", "在文件中查找");
  const count = matches?.starts.length || 0;
  return (
    <div
      className="wa-file-find"
      role="search"
      aria-label={label + " · " + name}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.key !== "Enter") return;
        if (!(e.target instanceof HTMLInputElement)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.target === input.current) move(e.shiftKey ? -1 : 1);
        else replace(replacement, false);
      }}
    >
      <div>
        <button
          title={tr("Replace", "替换")}
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          <ChevronRight />
        </button>
        <input
          ref={input}
          aria-label={label}
          placeholder={label}
          title={name}
          spellCheck={false}
          value={search.query}
          onChange={(e) =>
            setSearch({ ...search, query: e.target.value, offset: 0 })
          }
        />
        <button
          title={tr("Match case", "区分大小写")}
          aria-pressed={search.matchCase}
          onClick={() => setSearch({ ...search, matchCase: !search.matchCase })}
        >
          <CaseSensitive />
        </button>
        <span role="status" className={search.query && !count ? "wa-warn" : ""}>
          {count
            ? matches.index + 1 + " / " + count
            : search.query
              ? tr("No results", "无结果")
              : ""}
        </span>
        <button
          title={tr("Previous match (Shift+Enter)", "上一处 (Shift+Enter)")}
          disabled={!count}
          onClick={() => move(-1)}
        >
          <ArrowUp />
        </button>
        <button
          title={tr("Next match (Enter)", "下一处 (Enter)")}
          disabled={!count}
          onClick={() => move(1)}
        >
          <ArrowDown />
        </button>
        <button
          title={tr("Close search (Esc)", "关闭查找 (Esc)")}
          onClick={close}
        >
          <X />
        </button>
      </div>
      {expanded && (
        <div>
          <input
            placeholder={tr("Replace with", "替换为")}
            value={replacement}
            onChange={(e) => change(e.target.value)}
          />
          <button disabled={!count} onClick={() => replace(replacement, false)}>
            {tr("Replace", "替换")}
          </button>
          <ConfirmAction
            disabled={!count}
            question={tr(
              "Replace all matches in this file?",
              "替换当前文件中的所有匹配项？",
            )}
            action={() => replace(replacement, true)}
          >
            {tr("Replace all", "全部替换")}
          </ConfirmAction>
        </div>
      )}
    </div>
  );
}
