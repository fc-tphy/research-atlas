import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  Braces,
  Play,
  StepForward,
  CornerRightDown,
  Plus,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { api } from "./shared";
import { t } from "./locale";
import { SmallAction } from "./ResearchDesk";
import ResearchToolbarSelect from "./ResearchToolbarSelect";
import "@xterm/xterm/css/xterm.css";

type TerminalProps = {
  prefix: string;
  folderKey: string;
  layoutKey: string;
  toolbar: HTMLElement | null;
  terminalAt?: { debug?: string; path: string; nonce: number } | null;
};

export default function ResearchTerminal(props: TerminalProps) {
  const saved = props.layoutKey + ":session-type";
  const request = props.terminalAt,
    consumedKey = saved + ":folder-request";
  const newDirectory =
    request && sessionStorage.getItem(consumedKey) !== String(request.nonce)
      ? request.debug || (request.path ? "shell:" + request.path : "shell")
      : "";
  const [selection, select] = useState(() => ({
    choice: newDirectory || localStorage.getItem(saved) || "shell",
    openAt: newDirectory ? request.nonce : 0,
  }));
  const { choice, openAt } = selection;
  useEffect(() => {
    if (newDirectory) {
      sessionStorage.setItem(consumedKey, String(request.nonce));
      if (!request.debug) localStorage.setItem(saved, newDirectory);
      select({ choice: newDirectory, openAt: request.nonce });
    }
  }, [request?.nonce]);
  const [options, update] = useState([{ key: "shell", label: "Shell" }]);
  const [active, sessions] = useState<
    { id: string; choice: string; label: string }[] | null
  >(null);
  const [listError, setListError] = useState("");
  const load = () =>
    api(
      props.prefix +
        "/sessions?folder_key=" +
        encodeURIComponent(props.folderKey),
    )
      .then((r) => {
        update([
          ...r.choices,
          ...r.active
            .filter(
              (s) =>
                s.choice.startsWith("shell:") || s.choice.startsWith("debug:"),
            )
            .map((s) => ({
              key: s.choice,
              label: s.choice.startsWith("debug:")
                ? s.label
                : "Shell · " + s.choice.slice(6),
            })),
        ]);
        sessions(r.active);
        setListError("");
      })
      .catch((err) => setListError(err.message));
  useEffect(() => {
    void load();
  }, [props.prefix, props.folderKey]);
  const optionKey =
    choice === "shell" ? props.layoutKey : props.layoutKey + ":" + choice;
  const savedId = localStorage.getItem(optionKey + ":terminal");
  const matching = active?.filter((s) => s.choice === choice);
  const running = matching?.find((s) => s.id === savedId) || matching?.[0];
  const choices = options.map((o) => ({ value: o.key, label: o.label }));
  if (!choices.some((o) => o.value === choice)) {
    choices.push({
      value: choice,
      label: choice.startsWith("shell:")
        ? "Shell · " + choice.slice(6)
        : choice.startsWith("debug:")
          ? "LLDB"
          : choice,
    });
  }
  return (
    <>
      {props.toolbar &&
        createPortal(
          <ResearchToolbarSelect
            className="rs-session-picker"
            label={t("课题计算会话")}
            options={choices}
            value={choice}
            onFocus={load}
            onChange={(value) => {
              if (!value.startsWith("debug:"))
                localStorage.setItem(saved, value);
              select({ choice: value, openAt: 0 });
            }}
          />,
          props.toolbar,
        )}
      {active && (
        <TerminalSession
          key={optionKey + ":" + openAt}
          {...props}
          layoutKey={optionKey}
          choice={choice}
          running={running?.id}
          explicitOpen={!!openAt}
        />
      )}
      {!active && listError && (
        <div className="rs-terminal-message" role="alert">
          {listError}
          <button onClick={load}>
            <RotateCcw size={13} />
            {t("重新连接终端")}
          </button>
        </div>
      )}
    </>
  );
}

function TerminalSession({
  prefix,
  folderKey,
  layoutKey,
  toolbar,
  choice,
  running,
  explicitOpen,
}: TerminalProps & {
  choice: string;
  running?: string;
  explicitOpen: boolean;
}) {
  const key = layoutKey + ":terminal";
  const [session, setSession] = useState(
    () =>
      running ||
      (explicitOpen || localStorage.getItem(key) === null
        ? crypto.randomUUID()
        : ""),
  );
  const existingOnly = useRef(!!running);
  const [shell, setShell] = useState(""),
    [ended, setEnded] = useState(!session),
    [error, setError] = useState(""),
    [closing, setClosing] = useState(false);
  const [attempt, retry] = useState(0);
  const writeDebug = useRef<((text: string) => void) | undefined>(undefined);
  const host = useRef<HTMLDivElement>(null);
  const endpoint = prefix + "/terminal/" + session;
  useEffect(() => {
    if (!session) return;
    const element = host.current!;
    const controller = new AbortController();
    const { signal } = controller;
    const term = new Terminal({
      fontFamily: "SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.22,
      scrollback: 3000,
      cursorBlink: true,
      disableStdin: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    function colors() {
      const css = getComputedStyle(element);
      term.options.theme = {
        background: css.backgroundColor,
        foreground: css.color,
        cursor: css.color,
        selectionBackground: "rgba(102, 151, 201, 0.42)",
      };
    }
    colors();
    term.open(element);
    fit.fit();
    const resize = new ResizeObserver(() => {
      if (element.clientWidth && element.clientHeight) fit.fit();
    });
    resize.observe(element);
    const theme = new MutationObserver(colors);
    theme.observe(document.documentElement, { attributes: true });
    theme.observe(document.body, { attributes: true });
    const send = (op: string, values = {}) =>
      api(endpoint, "PUT", { op, folder_key: folderKey, ...values });
    let connected = false,
      writing = false,
      failed = false,
      input = "";
    function rememberExit() {
      if (localStorage.getItem(key) === session) localStorage.setItem(key, "");
      setEnded(true);
    }
    function failure(err: any) {
      if (signal.aborted || failed) return;
      failed = true;
      term.options.disableStdin = true;
      if (connected && err.status === 404) {
        rememberExit();
        return;
      }
      setError(err.message);
    }
    async function flushInput() {
      if (writing) return;
      writing = true;
      try {
        while (input && !failed) {
          let cut = Math.min(input.length, 16384);
          if (cut < input.length && /[\uD800-\uDBFF]/.test(input[cut - 1]))
            cut--;
          const text = input.slice(0, cut);
          input = input.slice(cut);
          await send("write", { text });
        }
      } catch (err) {
        failure(err);
      } finally {
        writing = false;
      }
    }
    async function connect() {
      const info = await send("open", {
        cols: term.cols,
        rows: term.rows,
        choice,
        reuse_choice: true,
        existing_only: existingOnly.current,
      });
      if (signal.aborted) return;
      if (info.missing) {
        rememberExit();
        setSession("");
        return;
      }
      existingOnly.current = true;
      localStorage.setItem(key, info.id || session);
      if (info.id && info.id !== session) {
        setSession(info.id);
        return;
      }
      connected = true;
      setShell(info.shell);
      if (info.exit === null) {
        term.options.disableStdin = false;
        writeDebug.current = (command) => {
          input += command + "\r";
          void flushInput();
        };
        term.onData((text) => {
          input += text;
          void flushInput();
        });
        // Serialize changes to keep the PTY at the last size after dragging the divider.
        let resizing = send("resize", {
          cols: term.cols,
          rows: term.rows,
        }).catch(failure);
        term.onResize((size) => {
          resizing = resizing.then(() => send("resize", size)).catch(failure);
        });
      }
      term.focus();
      let offset = 0;
      while (!signal.aborted) {
        const result = await api(
          endpoint +
            "?folder_key=" +
            encodeURIComponent(folderKey) +
            "&offset=" +
            offset,
          "GET",
          undefined,
          signal,
        );
        if (signal.aborted) return;
        if (result.truncated) term.reset();
        if (result.bytes) {
          const bytes = Uint8Array.from(atob(result.bytes), (char) =>
            char.charCodeAt(0),
          );
          await new Promise<void>((done) => term.write(bytes, done));
        }
        offset = result.offset;
        if (result.exit !== null) {
          term.options.disableStdin = true;
          rememberExit();
          return;
        }
      }
    }
    connect().catch(failure);
    return () => {
      writeDebug.current = undefined;
      controller.abort();
      resize.disconnect();
      theme.disconnect();
      term.dispose();
    };
  }, [endpoint, folderKey, session, attempt, choice]);
  async function stop() {
    setClosing(true);
    try {
      await api(endpoint, "PUT", { op: "close", folder_key: folderKey });
      if (localStorage.getItem(key) === session) localStorage.setItem(key, "");
      setSession("");
      setEnded(true);
      setError("");
      setShell("");
    } catch (e) {
      setError(e.message);
    } finally {
      setClosing(false);
    }
  }
  function start() {
    const next = crypto.randomUUID();
    existingOnly.current = false;
    setShell("");
    setError("");
    setEnded(false);
    setSession(next);
  }
  return (
    <>
      {toolbar &&
        createPortal(
          <>
            {shell && (choice === "shell" || choice.startsWith("shell:")) && (
              <span className="rs-shell-name" title={shell}>
                {shell}
              </span>
            )}
            {session && !ended && choice.startsWith("debug:") && (
              <>
                <SmallAction
                  label="继续运行"
                  onClick={() => writeDebug.current?.("continue")}
                >
                  <Play size={13} />
                </SmallAction>
                <SmallAction
                  label="单步跳过"
                  onClick={() => writeDebug.current?.("next")}
                >
                  <StepForward size={13} />
                </SmallAction>
                <SmallAction
                  label="单步进入"
                  onClick={() => writeDebug.current?.("step")}
                >
                  <CornerRightDown size={13} />
                </SmallAction>
                <SmallAction
                  label="局部变量"
                  onClick={() => writeDebug.current?.("frame variable")}
                >
                  <Braces size={13} />
                </SmallAction>
              </>
            )}
            {session && !ended && (
              <SmallAction label="结束终端" disabled={closing} onClick={stop}>
                <Trash2 size={13} />
              </SmallAction>
            )}
          </>,
          toolbar,
        )}
      {session && <div key={session} className="rs-terminal" ref={host} />}
      {(ended || error) && (
        <div className="rs-terminal-message">
          <span role={error ? "alert" : "status"}>
            {error || t("终端已结束")}
          </span>
          {error && !ended ? (
            <button
              onClick={() => {
                setError("");
                retry((n) => n + 1);
              }}
            >
              <RotateCcw size={13} />
              {t("重新连接终端")}
            </button>
          ) : (
            <button onClick={start}>
              <Plus size={13} />
              {t("新建终端")}
            </button>
          )}
        </div>
      )}
    </>
  );
}
