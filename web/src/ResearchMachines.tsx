import { canStartDrag } from "./primaryDrag";
import { useDesk } from "./workspaceUI";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Laptop,
  Server,
  FolderOpen,
  Terminal,
} from "lucide-react";
import { atButton } from "./Nearby";
import { SmallAction } from "./WorkspacePanes";
import { tr } from "./writingUtils";
import { type Row } from "./shared";
import { onDemand } from "./onDemand";

import "./remote-ssh.css";

const RemoteWorkspace = onDemand(() => import("./RemoteWorkspace"));
type Menu = {
  anchor: ReturnType<typeof atButton>;
  type: string;
  machine: string;
};
export type Host = Row & {
  id: string;
  session: string;
  host: string;
  root: string;
  options: Row;
  view_id: string;
};
function restore(key: string): Host[] {
  try {
    const rows = JSON.parse(sessionStorage.getItem(key) || "[]");
    return (Array.isArray(rows) ? rows : [rows])
      .filter((r) => r?.session && r?.options)
      .map((r) => ({ ...r, id: r.id || crypto.randomUUID() }));
  } catch {
    return [];
  }
}
export function useMachines(library: string, owner: string) {
  const storageKey = "atlas-ssh:" + library;
  const [peers, update] = useState(() => restore(storageKey));
  const [current, setCurrent] = useState(
    () => sessionStorage.getItem(storageKey + ":active") ?? peers[0]?.id ?? "",
  );
  const ui = useDesk();
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const hidden = ui.focusPanels ? !ui.focusPanels.directory : sidebarHidden;
  const hide = (next: boolean) => ui.focusPanels
    ? ui.revealPanel("directory", !next) : setSidebarHidden(next);
  const [localHeader, attachLocalHeader] = useState<HTMLDivElement | null>(
    null,
  );
  const [slots, roots] = useState<Record<string, HTMLDivElement>>({});
  const [menu, popup] = useState<Menu | null>(null);
  const [lost, offline] = useState<Record<string, boolean>>({});
  const [width, save] = useState<number>(
    () => Number(localStorage.getItem(storageKey + ":width")) || undefined,
  );
  const guards = useRef(new Map<string, () => Promise<void>>()).current;
  const selected = peers.find((p) => p.id === current);
  const active = selected?.id || "";
  const connected = !!peers.length;
  useEffect(() => {
    if (connected) sessionStorage.setItem(storageKey, JSON.stringify(peers));
    else sessionStorage.removeItem(storageKey);
  }, [storageKey, peers]);
  useEffect(() => {
    sessionStorage.setItem(storageKey + ":active", active);
  }, [storageKey, active]);
  useEffect(() => {
    if (!connected) return;
    const flush = async (reason?: string) => {
      if (reason === "chat") return;
      for (const f of guards.values()) await f();
    };
    (window as any).__atlasSave = flush;
    return () => {
      if ((window as any).__atlasSave === flush)
        delete (window as any).__atlasSave;
    };
  }, [connected, guards]);
  const attach = useCallback((id: string, el: HTMLDivElement | null) => {
    roots((prev) => {
      if (prev[id] === el) return prev;
      const next = { ...prev };
      if (el) next[id] = el;
      else delete next[id];
      return next;
    });
  }, []);
  const select = useCallback((id: string) => {
    setCurrent(id);
    popup(null);
  }, []);
  function change(id: string, next: Row | null) {
    if (!next) {
      update((prev) => prev.filter((p) => p.id !== id));
      if (active === id) setCurrent("");
      popup(null);
      return;
    }
    const { alongside, ...info } = next;
    const host = { ...info, id: id || crypto.randomUUID() } as Host;
    update((prev) =>
      id ? prev.map((p) => (p.id === id ? host : p)) : [...prev, host],
    );
    select(host.id);
    hide(false);
  }
  function open(button: HTMLElement, type: string, machine = active) {
    popup({ anchor: atButton(button), type, machine });
  }
  const common = {
    storageKey,
    owner,
    guards,
    dismiss: () => popup(null),
    peers,
    lost,
    select,
    open,
  };
  return {
    storageKey,
    connected,
    active,
    selected,
    activeLost: !!lost[active],
    peers,
    menu,
    select,
    open,
    hidden,
    hide,
    width,
    slots,
    attach,
    localHeader,
    attachLocalHeader,
    save: (n?: number) => {
      save(n);
      localStorage.setItem(storageKey + ":width", String(n || 0));
    },
    panels: (
      <>
        {menu?.type === "connect" && (
          <RemoteWorkspace
            {...common}
            peer={null}
            menu={menu}
            change={(next) => change("", next)}
          />
        )}
        {peers.map((peer) => (
          <RemoteWorkspace
            key={peer.id}
            {...common}
            peer={peer}
            treeSlot={slots[peer.id]}
            visible={active === peer.id}
            sidebar={!hidden}
            showSidebar={() => hide(false)}
            setLost={(value) =>
              offline((old) => ({ ...old, [peer.id]: value }))
            }
            menu={
              menu?.type !== "connect" && menu?.machine === peer.id
                ? menu
                : null
            }
            change={(next) => change(next?.alongside ? "" : peer.id, next)}
            showMenu={(el, type) => open(el, type, peer.id)}
          />
        ))}
      </>
    ),
  };
}
export type Machines = ReturnType<typeof useMachines>;

export function hostLabel(host: Row) {
  const value = host.host as string;
  if (!host.port) return value;
  const at = value.lastIndexOf("@") + 1;
  return (
    value.slice(0, at) +
    (value.includes(":") ? "[" + value.slice(at) + "]" : value.slice(at)) +
    ":" +
    host.port
  );
}
function Branch({
  peer,
  machines: m,
  folder,
}: {
  peer?: Host;
  machines: Machines;
  folder?: string;
}) {
  const id = peer?.id || "",
    current = m.active === id;
  const [fold, setFold] = useState(false);
  const attach = useCallback(
    (el: HTMLDivElement | null) => m.attach(id, el),
    [m.attach, id],
  );
  const name = peer ? hostLabel(peer) : tr("Local", "本机");
  const showFolder =
    peer &&
    m.peers.some((other) => other.id !== peer.id && hostLabel(other) === name);
  const branchName = showFolder
    ? name + " · " + (peer.root.split("/").filter(Boolean).pop() || peer.root)
    : name;
  useEffect(() => {
    if (current) setFold(false);
  }, [current, folder]);
  return (
    <div
      className="rs-machine"
      data-machine={id || "local"}
      data-empty={(!peer && !folder) || undefined}
      data-current={current}
      data-fold={fold}
    >
      <div className="rs-machine-heading">
        {(peer || folder) && (
          <button
            aria-label={branchName}
            aria-expanded={!fold}
            onClick={() => setFold(!fold)}
          >
            {fold ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </button>
        )}
        <button
          aria-label={branchName}
          data-atlas-machine={peer ? (peer.ai_read === false ? undefined : "remote") : "local"}
          title={name + " · " + (peer?.root || folder || "")}
          aria-current={current}
          onClick={() => {
            m.select(id);
            setFold(false);
          }}
        >
          {peer ? <Server size={14} /> : <Laptop size={14} />}
          <strong>
            <bdi dir="ltr">{branchName}</bdi>
          </strong>
        </button>
        {peer ? (
          <>
            <SmallAction
              label={tr("Open remote folder…", "打开远程文件夹…")}
              onClick={(e) => {
                m.select(id);
                setFold(false);
                m.open(e.currentTarget, "folder", id);
              }}
            >
              <FolderOpen size={14} />
            </SmallAction>
            <SmallAction
              label={tr("Remote terminal", "远程终端")}
              onClick={(e) => {
                m.select(id);
                m.open(e.currentTarget, "terminal", id);
              }}
            >
              <Terminal size={14} />
            </SmallAction>
          </>
        ) : (
          <div className="rs-local-project" ref={m.attachLocalHeader} />
        )}
      </div>
      <div className="rs-machine-files" hidden={fold} ref={attach} />
    </div>
  );
}
// The trees contain portals. Resize their hosts, not the explorers or editors.
// Keep proportions between visible siblings, including after a window resize.
function MachineDivider({ save }: { save: (values: number[]) => void }) {
  const drag = useRef<{
    start: number;
    apply: (dy: number) => void;
    finish: () => void;
  } | null>(null);
  function begin(handle: HTMLElement, start: number) {
    const list = handle.parentElement!;
    const panels = Array.from(
      list.querySelectorAll<HTMLElement>(":scope > .rs-machine"),
    );
    const bottom = handle.nextElementSibling as HTMLElement;
    const bounds = panels.map((panel) => panel.getBoundingClientRect().height);
    const sizes = panels.map((panel, i) =>
      getComputedStyle(panel).flexGrow === "0" ? 0 : bounds[i],
    );
    const j = panels.indexOf(bottom);
    // Folded headings have no resizable area. Share the drag with the
    // closest expanded branch above, even across collapsed servers.
    let i = j - 1;
    while (i >= 0 && !sizes[i]) i--;
    if (i < 0 || !sizes[j]) return;
    const minAbove = parseFloat(getComputedStyle(panels[i]).minHeight);
    const minBelow = parseFloat(getComputedStyle(panels[j]).minHeight);
    const a = sizes[i],
      b = sizes[j];
    return {
      start,
      apply(dy: number) {
        const delta = Math.max(minAbove - a, Math.min(b - minBelow, dy));
        sizes[i] = a + delta;
        sizes[j] = b - delta;
        const average =
          sizes.reduce((n, x) => n + x, 0) / sizes.filter(Boolean).length;
        panels.forEach((panel, k) => {
          if (sizes[k])
            panel.style.setProperty(
              "--tree-weight",
              String(sizes[k] / average),
            );
        });
        handle.setAttribute(
          "aria-valuenow",
          String(Math.round((100 * sizes[i]) / (a + b))),
        );
      },
      finish() {
        save(
          panels.map(
            (p) => Number(p.style.getPropertyValue("--tree-weight")) || 1,
          ),
        );
      },
    };
  }
  return (
    <div
      className="rs-machine-divider"
      role="separator"
      aria-orientation="horizontal"
      aria-label={tr("Resize folder trees", "调整目录树高度")}
      tabIndex={0}
      title={tr(
        "Drag to resize · Double-click to balance",
        "拖动调整高度 · 双击均分",
      )}
      onPointerDown={(e) => {
        if (!canStartDrag(e)) return;
        e.preventDefault();
        drag.current = begin(e.currentTarget, e.clientY) || null;
        if (drag.current && e.nativeEvent.isTrusted) e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (drag.current && (!e.nativeEvent.isTrusted || e.currentTarget.hasPointerCapture(e.pointerId)))
          drag.current.apply(e.clientY - drag.current.start);
      }}
      onLostPointerCapture={() => {
        drag.current?.finish();
        drag.current = null;
      }}
      onDoubleClick={() => save([])}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          save([]);
          return;
        }
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        e.preventDefault();
        const resize = begin(e.currentTarget, 0);
        resize?.apply(e.key === "ArrowUp" ? -16 : 16);
        resize?.finish();
      }}
    />
  );
}

export function MachineTree({
  machines: m,
  folder,
  children,
}: {
  machines: Machines;
  folder?: string;
  children: React.ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const key = m.storageKey + ":tree-sizes:" + m.peers.length;
  const apply = useCallback((values: number[]) => {
    list.current
      ?.querySelectorAll<HTMLElement>(":scope > .rs-machine")
      .forEach((p, i) => {
        const value = values[i];
        p.style.setProperty(
          "--tree-weight",
          String(Number.isFinite(value) && value > 0 ? value : 1),
        );
      });
  }, []);
  React.useLayoutEffect(() => {
    try {
      apply(JSON.parse(localStorage.getItem(key) || "[]"));
    } catch {
      apply([]);
    }
  }, [key, apply]);
  function save(values: number[]) {
    apply(values);
    localStorage.setItem(key, JSON.stringify(values));
  }
  return (
    <aside className="rs-tree rs-machine-tree" hidden={m.hidden}>
      <div className="rs-machine-list" ref={list}>
        <Branch machines={m} folder={folder} />
        {m.peers.map((p) => (
          <React.Fragment key={p.id}>
            <MachineDivider save={save} />
            <Branch machines={m} peer={p} />
          </React.Fragment>
        ))}
      </div>
      {children}
    </aside>
  );
}
