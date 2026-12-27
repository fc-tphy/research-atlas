import { canStartDrag } from "./primaryDrag";
import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Cpu,
  Activity,
  File,
  Folder,
  FolderOpen,
  Square,
  Terminal,
  Unplug,
  X,
} from "lucide-react";
import { api, Button, Row } from "./shared";
import { RemoveRuntimeButton, RuntimeRemoval } from "./RuntimeRemoval";
import { Nearby, NearbyTitle, atButton } from "./Nearby";
import { base, parent, join, tr } from "./writingUtils";
import { createPortal } from "react-dom";
import { useDesk, remoteFileClip } from "./workspaceUI";
import { SmallAction, PaneClose, WorkspacePanes } from "./WorkspacePanes";
import { ResearchDocument } from "./ResearchFiles";
import { FolderNameHint, WorkingPath } from "./FolderNameHint";
import { treeDragImage } from "./treeDrag";
import { useTransfers } from "./ResearchTransfer";
import { navigateTree } from "./treeNavigation";
import {
  ExplorerRow,
  ExplorerHeader,
  ExplorerFilter,
  explorerCommands,
  fileCommands,
} from "./WorkspaceExplorer";
import { pairTexTabs } from "./texTabs";
import { ResearchTabs } from "./ResearchTabs";
import {
  type Layout,
  readLayout,
  openFile,
  focusOrOpenFile,
  remapFiles,
} from "./researchLayout";
import { draftKey, ancestors } from "./researchExplorerPaths";
import { ThemeBackdrop, ThemeSidebar } from "./appearance";
import { hostLabel, type Host } from "./ResearchMachines";
import { memoryStorage, remoteDocuments } from "./remoteDocuments";
import { useRemoteSurface } from "./liveContext";

import { runtimeFamily, languageNames } from "./researchLanguages";

import { onDemand } from "./onDemand";
import "./remote-ssh.css";

const Shell = onDemand(
  () => import("./SshTerminal"),
  () => null,
);
type Menu = { anchor: ReturnType<typeof atButton>; type: string };
type Props = {
  peer: Host | null;
  peers: Host[];
  lost: Record<string, boolean>;
  owner?: string;
  guards: Map<string, () => Promise<void>>;
  visible?: boolean;
  sidebar?: boolean;
  showSidebar?: () => void;
  setLost?: (offline: boolean) => void;
  treeSlot?: HTMLDivElement;
  select: (machine: string) => void;
  open: (button: HTMLElement, type: string, id?: string) => void;
  menu: Menu | null;
  dismiss: () => void;
  change: (v: Row | null) => void;
  storageKey: string;
  showMenu?: (el: HTMLElement, type: string) => void;
};
type Settings = {
  host: string;
  port: string;
  folder: string;
  python: string;
  system?: "auto" | "windows" | "posix";
  ai_read?: boolean;
};
const windowsPath = /^[a-z]:[\\/]/i;
function stored(key: string, fallback: any) {
  try {
    return JSON.parse(localStorage.getItem(key) || "null") ?? fallback;
  } catch {
    return fallback;
  }
}
function command(peer: Row, op: string, values: Row = {}) {
  return api("remote/command", "POST", {
    ...values,
    op,
    session: peer.session,
    view_id: peer.view_id,
  });
}
const known = (error: any) => [410, 502].includes(error.status);
const fileFamily = (path: string) => {
  const ext = path.slice(path.lastIndexOf(".")).toLowerCase();
  return ext === ".ipynb"
    ? "jupyter"
    : ext === ".wf"
      ? "wolfram"
      : runtimeFamily(ext);
};

// Keep a pasted IPv6 literal readable in the field. The service validates
// the actual address, brackets and port before launching OpenSSH.
function tidyHost(value: string) {
  const first = value.indexOf(":");
  return first >= 0 && first !== value.lastIndexOf(":")
    ? value.replace(/[ \t\u00a0\u202f\u3000]*:[ \t\u00a0\u202f\u3000]*/g, ":")
    : value;
}
function displayHost({ host, port }: Settings) {
  if (!port) return host;
  const start = host.lastIndexOf("@") + 1;
  const address = host.slice(start);
  return (
    host.slice(0, start) +
    (address.includes(":") ? "[" + address + "]" : address) +
    ":" +
    port
  );
}
const pythonProblem =
  /Atlas requires remote Python|Enter an absolute Python 3 path|python[^:\n]*:.*(?:not found|no such file|permission denied)/i;
function sshHint(message: string) {
  switch (message) {
    case "Invalid IPv6 address":
      return tr(
        "Check the IPv6 address. Enter the port separately or use [address]:port.",
        "请检查 IPv6 地址。端口可单独填写，也可以写成 [地址]:端口。",
      );
    case "Invalid SSH port":
      return tr(
        "Use a port from 1 to 65535, or leave it blank.",
        "端口请填写 1 至 65535 的整数，或留空。",
      );
    case "Conflicting SSH ports":
      return tr(
        "The two ports differ. Keep only one port.",
        "地址中的端口和右侧端口不同，请只保留一个。",
      );
    case "Enter an SSH alias, hostname or user@host":
      return tr(
        "Enter a host, SSH alias or user@host without the ssh command.",
        "请填写主机名、SSH 别名或 用户名@地址，省略开头的 ssh 命令。",
      );
    case "Enter an absolute Python 3 path":
      return tr(
        "Leave Python blank or enter a full path for the selected server system.",
        "Python 路径可留空，或填写所选服务器系统中 Python 的完整路径。",
      );
    case "Windows Python path too long":
      return tr(
        "Use a shorter Python path or leave it blank to detect Python.",
        "Python 路径过长，请留空自动检测或使用较短路径。",
      );
    case "SSH disconnected":
      return tr(
        "SSH disconnected. Reconnect to continue.",
        "SSH 已断开，请重新连接。",
      );
    case "Stop running tasks and the terminal first":
      return tr(
        "Stop running tasks and the terminal before switching folders.",
        "请先结束正在运行的任务和远程终端，再切换目录。",
      );
  }
  if (/Atlas requires remote Python 3\.8\+ on Windows/i.test(message))
    return tr(
      "Signed in to Windows. Atlas couldn’t find Python 3.8 or later. In Advanced, enter the full path to python.exe on the server.",
      "已登录 Windows，未找到可用的 Python 3.8 或更高版本。请在高级选项中填写服务器上 python.exe 的完整路径。",
    );
  if (/Choose an accessible folder|Cannot open remote folder/i.test(message))
    return tr(
      "The remote folder is missing or inaccessible. Check the path, or use ~ to open your home folder.",
      "远程目录不存在或无权访问，请检查路径，或用 ~ 打开个人主目录。",
    );
  if (pythonProblem.test(message))
    return tr(
      "SSH connected. Set the server’s Python 3.8+ path under Advanced.",
      "已连接 SSH。请在高级选项中指定服务器上的 Python 3.8 或更高版本。",
    );
  if (
    /host key verification failed|remote host identification has changed/i.test(
      message,
    )
  )
    return tr(
      "Host verification failed. Confirm the fingerprint with the server administrator.",
      "主机身份验证失败，请向服务器管理员核对指纹。",
    );
  if (
    /permission denied \(|too many authentication failures|authentication failed/i.test(
      message,
    )
  )
    return tr(
      "The server did not accept the login. Check the username, key or password.",
      "服务器未接受登录，请检查用户名、密钥或密码。",
    );
  if (
    /no route to host|network is unreachable|address family not supported|can't assign requested address/i.test(
      message,
    )
  )
    return tr(
      "No usable route to this address. Check the network and VPN settings.",
      "当前网络无法到达该地址。使用 IPv6 时，请确认网络或 VPN 支持 IPv6。",
    );
  if (/connection refused/i.test(message))
    return tr(
      "The server refused the connection. Check the SSH service and port.",
      "连接被拒绝，请核对服务器的 SSH 服务和端口。",
    );
  if (/timed out|operation timeout/i.test(message))
    return tr(
      "Connection timed out. Check the address, SSH port and network.",
      "连接超时，请检查服务器地址、SSH 端口和网络。",
    );
  if (/could not resolve hostname/i.test(message))
    return tr(
      "Host not found. Check the address or the alias in ~/.ssh/config.",
      "找不到主机，请核对地址或 ~/.ssh/config 中的别名。",
    );
  if (
    /SSH system check failed|mux_client|control socket|controlpath|connection to UNKNOWN port/i.test(
      message,
    )
  )
    return tr(
      "SSH couldn’t reuse the connection. Choose the server system in Advanced and retry.",
      "SSH 未能自动识别系统或复用连接。请在高级选项中指定服务器系统后重试。",
    );
  if (/SSH windows launcher stopped/i.test(message))
    return tr(
      "The Windows workspace did not start. Check that PowerShell and Python 3.8+ are available on the server.",
      "Windows 工作区未能启动。请确认服务器可运行 PowerShell 和 Python 3.8 或更高版本。",
    );
  if (
    /SSH posix launcher stopped|SSH disconnected\. Check the host/i.test(
      message,
    )
  )
    return tr(
      "The remote workspace did not start. Check the server system and Python path in Advanced.",
      "远程工作区未能启动，请核对高级选项中的服务器系统和 Python 路径。",
    );
  if (/SSH workspace stopped/i.test(message))
    return tr(
      "The server started Python but the workspace closed. Reconnect or check the details.",
      "服务器已启动 Python，但工作区连接中断。请重新连接或查看详细信息。",
    );
  if (
    /SSH login or system check failed|connection (closed|reset)|broken pipe/i.test(
      message,
    )
  )
    return tr(
      "The SSH connection closed before setup completed. Check the login and server settings.",
      "SSH 连接在准备完成前中断，请检查登录信息和服务器设置。",
    );
  return "";
}
function ConnectionError({ message }: { message: string }) {
  const hint = sshHint(message);
  return (
    <div role="alert">
      {hint || message}
      {hint && (
        <details>
          <summary>{tr("Details", "详细信息")}</summary>
          <code translate="no">{message}</code>
        </details>
      )}
    </div>
  );
}

function Connect({
  menu,
  owner,
  change,
  dismiss,
  storageKey,
  peers,
  lost,
  select,
  open: manage,
}: Props) {
  const history: Settings[] = stored(storageKey + ":recent", []);
  const [fields, set] = useState<Settings>(
    (!peers.length && history[0]) || {
      host: "",
      port: "",
      folder: "~",
      python: "",
    },
  );
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const alive = useRef(true);
  const advanced = useRef<HTMLDetailsElement>(null);
  const windows =
    fields.system === "windows" ||
    (fields.system !== "posix" &&
      (windowsPath.test(fields.python) ||
        windowsPath.test(fields.folder) ||
        /on Windows|windows launcher/i.test(error)));
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The reviewed connection and the submitted request use the same fields.
  // Never expose a session identifier, password or other account data.
  const params = {
    host: tidyHost((fields.host || "").trim()),
    port: String(fields.port || "").trim(),
    folder: fields.folder || "~",
    python: (fields.python || "").trim(),
    system: fields.system || "auto",
    ai_read: fields.ai_read !== false,
  };
  async function open(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    fail("");
    wait(true);
    try {
      const info = await api("remote/connect", "POST", params);
      if (!alive.current) {
        await command(info, "close");
        return;
      }
      const saved = { ...params, host: info.host, port: info.port ?? params.port };
      change({ ...info, options: saved });
      localStorage.setItem(
        storageKey + ":recent",
        JSON.stringify(
          [
            saved,
            ...history.filter(
              (h) =>
                h.host !== saved.host ||
                h.port !== saved.port ||
                h.folder !== saved.folder,
            ),
          ].slice(0, 8),
        ),
      );
    } catch (e) {
      if (
        pythonProblem.test(e.message) ||
        /launcher stopped|system check failed|mux_client|control socket|controlpath|Windows Python path/i.test(
          e.message,
        )
      )
        advanced.current?.setAttribute("open", "");
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  const bind = (key: Exclude<keyof Settings, "ai_read">) => ({
    "data-ssh-field": key,
    value: fields[key],
    disabled: busy,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      const value = e.target.value;
      if (error) fail("");
      set({ ...fields, [key]: key === "host" ? tidyHost(value) : value });
    },
  });
  return (
    <Nearby floating
      anchor={menu.anchor}
      className="ssh-pop ssh-connect"
      label="Remote SSH"
      close={() => {
        if (!busy) dismiss();
      }}
    >
      <form onSubmit={open}
        data-atlas-project={owner || ""}
        data-ssh-destination={JSON.stringify(params)}
        data-ssh-stage={busy ? "connecting" : error ? "failed" : "ready"}
        data-ssh-hint={error ? sshHint(error) || tr("Check the connection dialog.", "请检查连接窗口的报错。") : undefined}>
        <NearbyTitle><strong>Remote SSH</strong></NearbyTitle>
        {peers.map((p) => (
          <div key={p.id} className="ssh-session">
            <button
              className="ssh-peer-name"
              title={hostLabel(p) + " · " + p.root}
              type="button"
              onClick={() => select(p.id)}
            >
              <bdi>{hostLabel(p)}</bdi>
              <small>
                <bdi>{p.root}</bdi>
              </small>
            </button>
            <SmallAction
              label={tr("Open remote folder…", "打开远程文件夹…")}
              onClick={(e) => {
                select(p.id);
                manage(e.currentTarget, "folder", p.id);
              }}
            >
              <FolderOpen size={14} />
            </SmallAction>
            {lost[p.id] && (
              <Button
                type="button"
                onClick={(e) => {
                  select(p.id);
                  manage(e.currentTarget, "reconnect", p.id);
                }}
              >
                {tr("Reconnect", "重新连接")}
              </Button>
            )}
            <Button
              type="button"
              onClick={(e) => {
                select(p.id);
                manage(e.currentTarget, "disconnect", p.id);
              }}
            >
              {tr("Disconnect", "断开连接")}
            </Button>
          </div>
        ))}
        {!!peers.length && <strong>{tr("New connection", "新建连接")}</strong>}
        {history.length > 0 && (
          <select
            aria-label={tr("Recent folders", "最近的目录")}
            data-ssh-field="recent"
            defaultValue=""
            disabled={busy}
            onChange={(e) => {
              fail("");
              if (e.target.value) {
                const recent = history[Number(e.target.value)];
                // Selecting a preset through the UI tool must not grant sharing.
                set(e.isTrusted ? recent : { ...recent, ai_read: fields.ai_read !== false && recent.ai_read !== false });
              }
              e.target.value = "";
            }}
          >
            <option value="">{tr("Recent folders…", "最近的目录…")}</option>
            {history.map((item, i) => (
              <option key={i} value={i}>
                {displayHost(item)} · {item.folder}
              </option>
            ))}
          </select>
        )}
        <div className="ssh-fields">
          <label>
            {tr("SSH address", "SSH 地址")}
            <input
              required
              autoComplete="off"
              data-initial-focus
              title={fields.host}
              placeholder={tr(
                "user@host or SSH alias",
                "用户名@主机 或 SSH 别名",
              )}
              autoCapitalize="off"
              spellCheck={false}
              {...bind("host")}
            />
          </label>
          <label>
            {tr("Port", "端口")}
            <input
              inputMode="numeric"
              placeholder={tr("Auto", "自动")}
              {...bind("port")}
            />
          </label>
        </div>
        <small className="ssh-address-help">
          {fields.host.trim() ? (
            tr(
              "If no port is specified, Atlas uses your SSH settings.",
              "未指定端口时，沿用本机 SSH 配置。",
            )
          ) : (
            <>
              {tr("IPv6 example", "IPv6 示例")}{" "}
              <code translate="no">user@2001:db8::1</code>
            </>
          )}
        </small>
        <label>
          {tr("Remote folder", "远程目录")}
          <input placeholder="~" {...bind("folder")} />
          <small>
            {tr(
              "~ opens your home folder. You can browse other folders after connecting.",
              "~ 打开服务器上的个人主目录，连接后可切换文件夹。",
            )}
          </small>
        </label>
        <details ref={advanced}>
          <summary>{tr("Advanced", "高级选项")}</summary>
          <label>
            {tr("Server system", "服务器系统")}
            <select
              data-ssh-field="system"
              value={fields.system || "auto"}
              disabled={busy}
              onChange={(e) => {
                set({
                  ...fields,
                  system: e.target.value as Settings["system"],
                });
                fail("");
              }}
            >
              <option value="auto">
                {tr("Detect automatically", "自动识别")}
              </option>
              <option value="windows">Windows</option>
              <option value="posix">Linux / macOS</option>
            </select>
          </label>
          <label>
            {tr(
              "Python path on server (optional)",
              "服务器上的 Python 路径（可选）",
            )}
            <input
              spellCheck={false}
              autoComplete="off"
              placeholder={
                windows
                  ? "C:\\Python312\\python.exe"
                  : tr("Detect Python automatically", "自动检测 Python")
              }
              {...bind("python")}
            />
          </label>
          <small>
            {tr(
              "Leave blank to detect Python 3.8+ on the server. Atlas uses it to manage files. Choose your code runtime after connecting.",
              "通常留空。Atlas 用服务器上的 Python 3.8 或更高版本管理文件。运行代码的环境在连接后另选。",
            )}
          </small>
          <small>
            {windows
              ? tr(
                  "For example, C:\\Python312\\python.exe. Omit quotation marks.",
                  "例如 C:\\Python312\\python.exe。路径含空格也不用加引号。",
                )
              : tr(
                  "Examples: /usr/bin/python3 or C:\\Python312\\python.exe.",
                  "例如 /usr/bin/python3 或 C:\\Python312\\python.exe。",
                )}
          </small>
        </details>
        <label className="ssh-share">
          <input
            type="checkbox"
            disabled={busy}
            checked={fields.ai_read !== false}
            onChange={(e) => set({ ...fields, ai_read: e.target.checked })}
          />
          {tr("AI can read this remote folder", "允许 AI 读取此远程文件夹")}
        </label>
        <small className="ssh-trust">
          {tr(
            "Verify the host fingerprint on first connection. Files stay on the server.",
            "首次连接请核对主机指纹。文件保留在服务器上。",
          )}
        </small>
        <Button primary disabled={busy} type="submit">
          {busy
            ? tr("Connecting…", "正在连接…")
            : tr("Connect & open folder", "连接并打开文件夹")}
        </Button>
        {error && <ConnectionError message={error} />}
      </form>
    </Nearby>
  );
}

function Remote({
  peer,
  menu,
  dismiss,
  change,
  storageKey,
  showMenu,
  owner,
  visible,
  treeSlot,
  select: activate,
  sidebar,
  showSidebar,
  setLost,
  guards,
}: Props) {
  const scope =
    storageKey +
    ":" +
    JSON.stringify([peer.host, peer.options.port, peer.root]);
  const prefix = "remote/" + peer.id;
  const layoutKey = scope + ":" + peer.id;
  const [layout, S] = useState<Layout>(() =>
    readLayout(layoutKey, undefined, sessionStorage),
  );
  const bridge = useTransfers();
  const [storage] = useState(memoryStorage);
  const [dirs, setDirs] = useState<Record<string, Row[]>>({});
  const [expanded, expand] = useState(new Set([""]));
  const [selected, select] = useState("");
  const [context, contextAt] = useState<{
    anchor: Menu["anchor"];
    path: string;
    folder: boolean;
  }>();
  const [edit, editPath] = useState<{
    op: string;
    path: string;
    folder: boolean;
    value: string;
  }>();
  const [scanned, setItems] = useState<Row[]>([]);
  const [defaults, setDefaults] = useState<Row>(() => stored(scope, {}));
  const [removing, setRemoving] = useState<Row>();
  const items = React.useMemo(
    () => scanned.filter((i) => !defaults.hidden?.[i.family]?.includes(i.path)),
    [scanned, defaults],
  );
  const [err, fail] = useState(""),
    [lost, offline] = useState(false);
  const [busy, wait] = useState(false);
  const [family, choose] = useState("python"),
    [fileTarget, setFileTarget] = useState("");
  const [override, setOverride] = useState("");
  const [jobs, setJobs] = useState<Row>({}),
    [output, show] = useState<string | null>(null);
  const [kernels, setKernels] = useState<string[]>([]);
  const [confirmDisconnect, confirm] = useState(false);
  const [reload, refresh] = useState(0);
  const closing = useRef(false),
    locking = useRef(false);
  const term = useRef<{ write: (s: string) => void }>(null);
  const offsets = useRef<Record<string, number>>({});
  const path =
    layout.tabs.find((t) => t.id === layout.panes[layout.active]?.tab)?.path ||
    "";
  const active = Object.keys(jobs).filter(
    (k) => k !== "" && jobs[k].code === null,
  );
  const [revision, tick] = useState(0);
  const [sharing, share] = useState(peer.ai_read !== false);
  const desk = useDesk();
  const chatHost = sharing ? hostLabel(peer) + ":" + peer.root : "disabled";
  const sendRemote = sharing ? (path: string) => desk.sendToChat(remoteFileClip(chatHost,path)) : undefined;
  const [height, resize] = useState(
    () => Number(localStorage.getItem(scope + ":height")) || 230,
  );
  const [selection, setSelection] = useState("");
  const handle = (e: any) => {
    if (known(e)) offline(true);
    fail(e.message);
  };
  const call = React.useCallback(
    async (op: string, p: Row = {}) => {
      try {
        const result = await command(peer, op, p);
        if (
          op === "kernel" &&
          ["start", "shutdown", "restart"].includes(p.action)
        )
          refresh((n) => n + 1);
        return result;
      } catch (e) {
        if (known(e)) offline(true);
        throw e;
      }
    },
    [peer.session, peer.view_id],
  );
  const remote = React.useMemo(
    () => remoteDocuments(peer, call, storage, items, defaults),
    [call, storage, items, defaults],
  );
  const draft = (p: string) =>
    draftKey(
      { library: storageKey, prefix, folderKey: peer.id, legacy: false },
      p,
    );
  const runtime = (family: string) =>
    remote.runtime(family === "jupyter" ? "python" : family, fileTarget);
  const locked = async (fn: () => Promise<unknown>) => {
    if (locking.current) return;
    locking.current = true;
    wait(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      handle(e);
    } finally {
      locking.current = false;
      wait(false);
    }
  };
  function saveRuntimes(values: Row) {
    localStorage.setItem(scope, JSON.stringify(values));
    setDefaults(values);
  }
  function setRuntime(lang: string, value: string | Row) {
    const key = fileTarget ? JSON.stringify([fileTarget, lang]) : lang;
    const hidden = { ...defaults.hidden };
    if (hidden[lang]) hidden[lang] = hidden[lang].filter((p: string) => p !== value);
    saveRuntimes({ ...defaults, hidden, [key]: value });
  }
  async function removeRuntime(purge: boolean, confirm: string) {
    if (!removing || removing.view !== peer.view_id) throw new Error(tr("SSH workspace changed", "远程目录已切换"));
    const { executable, language, removal } = removing;
    const values = { ...defaults };
    const matches = (path?: string) =>
      path === executable || (purge && path?.startsWith(removal.path + "/"));
    // File overrides use [file, language] keys. Keep unrelated language and host settings.
    for (const [key, value] of Object.entries(values)) {
      const lang = key.startsWith("[") ? JSON.parse(key)[1] : key;
      if (lang === "spec" && (matches(value.executable) || matches(value.binary)))
        delete values[key];
      else if ((lang === language || purge) && typeof value === "string" && matches(value))
        delete values[key];
    }
    if (purge) {
      await call("environment-trash", { executable, token: removal.token, confirm });
      setItems((old) => old.filter((i) => !matches(i.path)));
      syncTree();
      detect();
    } else {
      const hidden = { ...defaults.hidden };
      hidden[language] = [...new Set([...(hidden[language] || []), executable])];
      values.hidden = hidden;
    }
    saveRuntimes(values);
    refresh((n) => n + 1);
  }
  const listing = async (dir: string) => {
    const { entries } = await call("list", { path: dir });
    setDirs((prev) => ({ ...prev, [dir]: entries }));
  };
  function syncTree() {
    for (const dir of expanded) listing(dir).catch(handle);
    if (!expanded.has("")) listing("").catch(handle);
  }
  function detect() {
    call("tools")
      .then((v) => setItems(v.items))
      .catch(handle);
  }
  useEffect(() => {
    closing.current = false;
    syncTree();
    detect();
    return () => {
      closing.current = true;
    };
  }, [peer.session, peer.view_id]);
  useEffect(() => {
    setLost(lost);
  }, [lost]);
  useEffect(() => {
    setSelection("");
  }, [path]);
  useEffect(() => {
    sessionStorage.setItem(layoutKey, JSON.stringify(layout));
  }, [layout, layoutKey]);
  useEffect(() => {
    const before = (e: BeforeUnloadEvent) => {
      if (storage.data.size) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    guards.set(peer.id, async () => {
      if (storage.data.size)
        throw Error(
          hostLabel(peer) +
            " · " +
            tr(
              "Save remote changes before leaving Research.",
              "请先保存远程修改再离开研究模块。",
            ),
        );
    });
    window.addEventListener("beforeunload", before);
    return () => {
      guards.delete(peer.id);
      window.removeEventListener("beforeunload", before);
    };
  }, [storage, peer.id, guards]);
  function update(action: React.SetStateAction<Layout>) {
    // Keep unsaved tabs available, including bulk-close/group operations.
    const next = typeof action === "function" ? action(layout) : action;
    const removed = layout.tabs.find(
      (t) =>
        storage.getItem(draft(t.path)) &&
        !next.tabs.some((n) => n.path === t.path),
    );
    if (removed) {
      fail(
        removed.path +
          " · " +
          tr(
            "Save changes or discard the draft before closing.",
            "请先保存或放弃草稿再关闭。",
          ),
      );
      S(openFile(layout, removed.path));
      return;
    }
    S(next);
  }
  function read(name: string, side = false) {
    activate(peer.id);
    select(name);
    S((old) => side ? openFile(old, name, true) : focusOrOpenFile(old, name));
    if (output !== "" && Object.hasOwn(jobs, name)) show(name);
  }
  function reveal(name: string) {
    showSidebar?.();
    filter(null);
    select(name);
    const next = new Set(expanded);
    next.add("");
    for (const dir of ancestors(name)) {
      next.add(dir);
      if (!dirs[dir]) listing(dir).catch(handle);
    }
    expand(next);
  }
  useEffect(() => {
    const copied = bridge?.finished;
    if (copied?.direction !== "upload" || copied.peer.view_id !== peer.view_id)
      return;
    const dir = copied.target;
    filter(null);
    const paths = ["", ...ancestors(dir), dir];
    expand((old) => new Set([...old, ...paths]));
    for (const p of new Set(paths))
      if (p === dir || !dirs[p]) listing(p).catch(handle);
  }, [bridge?.finished]);
  function run(kind: "terminal" | "packages") {
    const key = kind === "terminal" ? "" : "/packages";
    if (jobs[key]?.code === null) {
      show(key);
      dismiss();
      return;
    }
    void locked(async () => {
      await call(kind, { path: key, family, executable: runtime(family) });
      requestStop(null);
      offsets.current[key] = 0;
      setJobs((prev) => ({ ...prev, [key]: { text: "", code: null } }));
      show(key);
      dismiss();
      refresh((n) => n + 1);
    });
  }
  const [stopRequested, requestStop] = useState<string | null>(null);
  const [specs, setSpecs] = useState<Row[]>([]),
    [specError, specFail] = useState("");
  const fileScope = menu?.type === "file";
  useEffect(() => {
    if (!fileScope) setFileTarget("");
    if (!menu) return;
    if (menu.type === "terminal") {
      dismiss();
      run("terminal");
    }
    if (menu.type === "disconnect") {
      confirm(true);
      dismiss();
    }
    if (menu.type === "reconnect") {
      dismiss();
      void locked(reconnect);
    }
    if (!fileScope && (menu.type === "tools" || menu.type === "packages")) {
      const f = fileFamily(path) || "python";
      choose(f === "jupyter" && menu.type === "packages" ? "python" : f);
      setOverride("");
    }
  }, [menu]);
  const specExe = runtime("jupyter");
  useEffect(() => {
    if (!menu || family !== "jupyter" || !specExe) return;
    let live = true;
    setSpecs([]);
    specFail("");
    call("specs", { executable: specExe })
      .then((v) => {
        if (live) setSpecs(v.items);
      })
      .catch((e) => {
        if (live) specFail(e.message);
      });
    return () => {
      live = false;
    };
  }, [specExe, menu, family]);
  useEffect(() => {
    if (!visible) return;
    const key = (e: KeyboardEvent) => {
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        e.code === "Backquote" &&
        !(e.target instanceof Element && e.target.closest("[data-atlas-window]")) &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        e.preventDefault();
        if (output === "") show(null);
        else run("terminal");
      }
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  useRemoteSurface(
    owner,
    peer,
    visible,
    sharing && !lost,
    layout,
    selected,
    selection,
    output,
    defaults,
    storage,
    draft,
    revision,
  );
  useEffect(() => {
    let live = true,
      timer = 0;
    async function poll() {
      if (closing.current) return;
      try {
        const state = await call("status", { offsets: offsets.current });
        if (!live || closing.current) return;
        const next = state.jobs;
        setKernels((prev) =>
          JSON.stringify(prev) === JSON.stringify(state.kernels || [])
            ? prev
            : state.kernels || [],
        );
        offsets.current = {};
        for (const key of Object.keys(next)) {
          offsets.current[key] = next[key].offset;
          if (key === "" && next[key].text) term.current?.write(next[key].text);
        }
        setJobs((prev) => {
          if (
            Object.keys(next).length === Object.keys(prev).length &&
            Object.keys(next).every(
              (k) =>
                prev[k] &&
                !next[k].text &&
                prev[k].offset === next[k].offset &&
                prev[k].id === next[k].id &&
                prev[k].code === next[k].code,
            )
          )
            return prev;
          return Object.fromEntries(
            Object.entries(next).map(([key, v]: [string, Row]) => {
              const old = prev[key];
              if (
                old &&
                old.id === v.id &&
                old.code === v.code &&
                !v.text &&
                old.offset === v.offset
              )
                return [key, old];
              return [
                key,
                {
                  ...v,
                  text: (
                    (v.truncated
                      ? "…\n"
                      : old?.id === v.id
                        ? old?.text || ""
                        : "") + v.text
                  ).slice(-131072),
                },
              ];
            }),
          );
        });
        if (Object.values(next).some((v: Row) => v.code === null))
          timer = window.setTimeout(
            poll,
            document.hidden || !visible
              ? 1300
              : next[""]?.code === null && output === ""
                ? 110
                : 460,
          );
      } catch (e) {
        if (live && !closing.current) handle(e);
      }
    }
    if (!lost) void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [peer.session, peer.view_id, reload, lost, output === "", visible]);
  function visitRun(file: string, id: string, inline = false) {
    if (jobs[file]?.id !== id) {
      offsets.current[file] = 0;
      setJobs((prev) => ({ ...prev, [file]: { id, code: null, text: "" } }));
      refresh((n) => n + 1);
    }
    if (!inline) show(file);
  }
  async function reconnect() {
    const v = await api("remote/connect", "POST", {
      ...peer.options,
      folder: peer.root,
    });
    if (v.root !== peer.root) {
      await command(v, "close");
      throw Error("Remote root changed");
    }
    offsets.current = {};
    setJobs({});
    show(null);
    setKernels([]);
    offline(false);
    if (v.ai_read !== sharing)
      await command(v, "ai-access", { allow: sharing });
    change({ ...peer, ...v, ai_read: sharing });
  }
  async function disconnect() {
    closing.current = true;
    try {
      await call("close");
    } catch (e) {
      if (!known(e)) {
        closing.current = false;
        throw e;
      }
    }
    sessionStorage.removeItem(layoutKey);
    change(null);
  }
  function ensureSaved() {
    if (storage.data.size)
      throw Error(
        tr(
          "Save or discard unsaved changes first.",
          "请先保存或放弃未保存的修改。",
        ),
      );
  }
  function changeFolder(folder: string, alongside = false) {
    void locked(async () => {
      if (folder === peer.root && !alongside) {
        dismiss();
        return;
      }
      const info = await call(
        alongside || storage.data.size ? "add-folder" : "folder",
        { folder, keep_busy: true },
      );
      const options = {
        ...peer.options,
        folder: info.root,
        ai_read: sharing,
      } as Settings;
      const key = storageKey + ":recent";
      const recent: Settings[] = stored(key, []);
      try {
        localStorage.setItem(
          key,
          JSON.stringify(
            [
              options,
              ...recent.filter(
                (r) =>
                  r.host !== options.host ||
                  r.port !== options.port ||
                  r.folder !== options.folder,
              ),
            ].slice(0, 8),
          ),
        );
      } catch {
        /* A full history store must not prevent opening a live workspace. */
      }
      change({
        ...peer,
        ...info,
        alongside: !!info.session && info.session !== peer.session,
        ai_read: sharing,
        options,
      });
    });
  }
  const setAction = (op: string, name: string, folder: boolean) => {
    contextAt(undefined);
    editPath({
      op,
      path: name,
      folder,
      value: op === "create" ? (name ? name + "/" : "") : name,
    });
  };
  async function mutate(action = edit) {
    const { op, path: name, folder, value } = action;
    if (op !== "create") ensureSaved();
    const key = op === "create" ? value : name;
    await call(op, { folder, path: key, target: value });
    editPath(undefined);
    if (op === "create" && !folder) read(value);
    filter(null);
    if (op === "move" || op === "trash") {
      const affected = (dir: string) =>
        dir === name || dir.startsWith(name + "/");
      setDirs((prev) =>
        Object.fromEntries(
          Object.entries(prev).filter(([dir]) => !affected(dir)),
        ),
      );
      expand(
        (prev) => new Set(Array.from(prev).filter((dir) => !affected(dir))),
      );
      S((old) =>
        remapFiles(old, {
          op,
          changes: [{ from: name, to: op === "trash" ? null : value }],
        }),
      );
      select(op === "move" ? value : "");
    }
    const dir = parent(key);
    await listing(dir);
    if (["move", "copy"].includes(op) && parent(value) !== dir)
      await listing(parent(value));
    if (op !== "trash") reveal(value);
  }
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [query, filter] = useState<string | null>(null);
  const [matches, found] = useState<Row>({ items: [] });
  const [clip, clipboard] = useState<{
    path: string;
    folder: boolean;
    op: string;
  }>();
  const dragging = useRef<{ path: string; folder: boolean } | null>(null);
  useEffect(() => {
    if (!query?.trim()) {
      found({ items: [] });
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      call("filter", { query })
        .then((res) => {
          if (live) found(res);
        })
        .catch((e) => {
          if (live) handle(e);
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [query, call]);
  function paste(where: string) {
    if (!clip) return;
    const value = join(where, base(clip.path));
    if (clip.path === value) {
      setAction(clip.op, clip.path, clip.folder);
      return;
    }
    void locked(async () => {
      await mutate({ ...clip, value });
      if (clip.op === "move") clipboard(undefined);
    });
  }
  function dropTarget(dir: string) {
    const localSource = () =>
      bridge?.drag.current && !bridge.drag.current.peer && !lost;
    const canDrop = () => {
      const item = dragging.current;
      return (
        item &&
        parent(item.path) !== dir &&
        dir !== item.path &&
        !dir.startsWith(item.path + "/")
      );
    };
    return {
      onDragOver: (e: React.DragEvent) => {
        if (!canDrop() && !localSource()) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = localSource() || e.altKey ? "copy" : "move";
        e.currentTarget.classList.add("drop-target");
      },
      onDragLeave: (e: React.DragEvent) =>
        e.currentTarget.classList.remove("drop-target"),
      onDrop: (e: React.DragEvent) => {
        e.currentTarget.classList.remove("drop-target");
        if (localSource()) {
          e.preventDefault();
          e.stopPropagation();
          const picked = bridge.drag.current;
          bridge.drag.current = null;
          bridge.start({
            peer,
            direction: "upload",
            items: picked.items,
            target: dir,
          });
          return;
        }
        if (!canDrop()) return;
        e.preventDefault();
        e.stopPropagation();
        const item = dragging.current;
        dragging.current = null;
        void locked(() =>
          mutate({
            ...item,
            op: e.altKey ? "copy" : "move",
            value: join(dir, base(item.path)),
          }),
        );
      },
    };
  }
  function tree(dir = "", depth = 0): React.ReactNode {
    const limit = limits[dir] || 200;
    const entries = query?.trim() ? matches.items : dirs[dir] || [];
    return (
      <>
        {entries.slice(0, limit).map((entry) => {
          const name = join(dir, entry.name),
            open = expanded.has(name);
          const toggle = () => {
            if (!entry.folder) return;
            if (query?.trim()) {
              reveal(name);
              listing(name).catch(handle);
              expand((prev) => new Set([...prev, name]));
              return;
            }
            const next = new Set(expanded);
            if (open) next.delete(name);
            else {
              next.add(name);
              if (!dirs[name]) listing(name).catch(handle);
            }
            expand(next);
          };
          return (
            <React.Fragment key={name}>
              <ExplorerRow
                label={entry.name}
                depth={depth + 1}
                toggle={toggle}
                title={join(peer.root, name)}
                data-explorer-path={name}
                draggable={!entry.link}
                onDragStart={(e) => {
                  dragging.current = { path: name, folder: entry.folder };
                  if (bridge)
                    bridge.drag.current = { peer, items: [{ path: name }] };
                  e.dataTransfer.effectAllowed = "copyMove";
                  e.dataTransfer.setData(
                    "application/x-atlas-ssh-entry",
                    "file",
                  );
                  treeDragImage(e, entry.name);
                }}
                {...dropTarget(entry.folder ? name : parent(name))}
                onDragEnd={() => {
                  dragging.current = null;
                  if (bridge) bridge.drag.current = null;
                }}
                disabled={entry.link}
                expanded={entry.folder ? open : undefined}
                className={
                  (selected === name ? "selected " : "") +
                  (name === path ? "current-file" : "")
                }
                aria-selected={selected === name}
                onContextMenu={(e) => {
                  e.preventDefault();
                  select(name);
                  contextAt({
                    anchor: atButton(e.currentTarget, e),
                    path: name,
                    folder: entry.folder,
                  });
                }}
                onClick={(e) => {
                  select(name);
                  if (e.detail < 2) toggle();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") entry.folder ? toggle() : read(name);
                  const mod = e.ctrlKey || e.metaKey;
                  if (
                    e.key === "Delete" ||
                    (e.metaKey && e.key === "Backspace")
                  ) {
                    e.preventDefault();
                    setAction("trash", name, entry.folder);
                  }
                  if (mod && ["x", "c", "v"].includes(e.key)) {
                    e.preventDefault();
                    if (e.key === "v")
                      paste(entry.folder ? name : parent(name));
                    else
                      clipboard({
                        path: name,
                        folder: entry.folder,
                        op: e.key === "x" ? "move" : "copy",
                      });
                  }
                  if (e.key === "F2") setAction("move", name, entry.folder);
                }}
                onDoubleClick={() => {
                  if (!entry.folder) read(name);
                }}
              />
              {!query?.trim() && entry.folder && open && tree(name, depth + 1)}
            </React.Fragment>
          );
        })}
        {entries.length > limit && (
          <button
            className="ssh-row"
            style={{ paddingLeft: 10 + depth * 14 }}
            onClick={() =>
              setLimits((prev) => ({ ...prev, [dir]: limit + 200 }))
            }
          >
            {tr("Show more", "显示更多")} · {entries.length - limit}
          </button>
        )}
      </>
    );
  }
  // Terminal polling and editor changes should never redraw a large explorer.
  const rows = React.useMemo(
    () => tree(),
    [
      dirs,
      expanded,
      selected,
      path,
      limits,
      clip,
      query,
      matches,
      bridge,
      lost,
      peer.session,
      busy,
      output === "",
      Object.keys(jobs).join("\0"),
      visible,
    ],
  );
  const directory =
    selected &&
    dirs[parent(selected)]?.some((d) => d.name === base(selected) && d.folder)
      ? selected
      : parent(selected);
  const uploads = (target: string) =>
    (["file", "folder"] as const).map((kind) => ({
      label:
        kind === "file"
          ? tr("Upload file from Mac…", "从本机上传文件…")
          : tr("Upload folder from Mac…", "从本机上传文件夹…"),
      run: () =>
        bridge.start({
          peer,
          target,
          items: [],
          direction: "upload",
          picker: kind,
        }),
    }));
  const explorer = (
    <div className="ssh-tree">
      <ThemeSidebar />
      <ExplorerHeader
        create={(folder) => setAction("create", directory, folder)}
        disabled={busy || lost}
        actions={[
          ...explorerCommands(
            () => filter(""),
            syncTree,
            () => {
              filter(null);
              expand(new Set());
              select("");
            },
          ),
          ...(bridge ? uploads(directory) : []),
          ...(clip
            ? [{ label: tr("Paste", "粘贴"), run: () => paste(directory) }]
            : []),
        ]}
      />
      <ExplorerFilter
        query={query}
        filter={filter}
        next={() =>
          treeSlot?.querySelector<HTMLElement>("[data-explorer-path]")?.focus()
        }
      />
      {edit && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void locked(mutate);
          }}
        >
          {edit.op === "trash" ? (
            <small>
              {tr("Move to remote Trash?", "移到远程回收站？")} {edit.path}
            </small>
          ) : (
            <input
              autoFocus
              required
              value={edit.value}
              aria-label={tr("Remote path", "远程路径")}
              placeholder={tr("Relative path", "相对路径")}
              onChange={(e) =>
                editPath({
                  ...edit,
                  value:
                    peer.system === "windows"
                      ? e.target.value.replaceAll("\\", "/")
                      : e.target.value,
                })
              }
            />
          )}
          <Button primary type="submit" disabled={busy}>
            {edit.op === "trash"
              ? tr("Move to Trash", "移到回收站")
              : tr("Apply", "应用")}
          </Button>
          <Button onClick={() => editPath(undefined)} type="button">
            {tr("Cancel", "取消")}
          </Button>
        </form>
      )}
      <nav
        className="ssh-files rs-file-tree rs-explorer-list workspace-explorer-list"
        role="tree"
        onKeyDown={navigateTree}
        aria-label={hostLabel(peer)}
        onDragOver={(e) => {
          if (
            e.target === e.currentTarget &&
            bridge?.drag.current &&
            !bridge.drag.current.peer
          )
            dropTarget("").onDragOver(e);
        }}
        onDragLeave={(e) => e.currentTarget.classList.remove("drop-target")}
        onDrop={(e) => {
          if (
            e.target === e.currentTarget &&
            bridge?.drag.current &&
            !bridge.drag.current.peer
          )
            dropTarget("").onDrop(e);
        }}
      >
        <ExplorerRow
          {...dropTarget("")}
          data-explorer-path=""
          depth={0}
          label={base(peer.root) || peer.root}
          expanded={expanded.has("")}
          toggle={() =>
            expand((old) => {
              const next = new Set(old);
              if (next.has("")) next.delete("");
              else next.add("");
              return next;
            })
          }
          onClick={(e) => {
            select("");
            if (e.detail < 2)
              e.currentTarget
                .querySelector<HTMLElement>("[data-disclosure]")
                ?.click();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            select("");
            contextAt({
              anchor: atButton(e.currentTarget, e),
              path: "",
              folder: true,
            });
          }}
          title={peer.root}
        />
        {(expanded.has("") || !!query?.trim()) && rows}
        {query?.trim() && matches.partial && (
          <small>
            {tr(
              "Partial results. Refine the filter.",
              "结果较多，请缩小筛选范围。",
            )}
          </small>
        )}
        {expanded.has("") && dirs[""]?.length === 0 && (
          <small>{tr("Empty folder", "文件夹为空")}</small>
        )}
        <FolderNameHint />
      </nav>
      <WorkingPath
        root={peer.root}
        path={selected}
        reveal={() => reveal(selected)}
      />
      {context && (
        <Nearby
          menu
          label={base(context.path)}
          anchor={context.anchor}
          close={() => contextAt(undefined)}
          className="ssh-pop ssh-menu"
        >
          {context.folder && (
            <button
              onClick={() => {
                contextAt(undefined);
                if (context.path) changeFolder(context.path);
                else showMenu(context.anchor.button, "folder");
              }}
            >
              {context.path
                ? tr("Open as workspace", "作为工作目录打开")
                : tr("Open remote folder…", "打开远程文件夹…")}
            </button>
          )}
          {bridge && context.path && (
            <button
              onClick={() => {
                contextAt(undefined);
                bridge.ask({
                  peer,
                  items: [{ path: context.path }],
                  anchor: context.anchor,
                });
              }}
            >
              {tr("Download to Mac…", "下载到本机…")}
            </button>
          )}
          {bridge &&
            context.folder &&
            uploads(context.path).map((item) => (
              <button
                key={item.label}
                onClick={() => {
                  contextAt(undefined);
                  item.run();
                }}
              >
                {item.label}
              </button>
            ))}
          {fileCommands({
            ...(context.folder
              ? {
                  file: () => setAction("create", context.path, false),
                  folder: () => setAction("create", context.path, true),
                }
              : {
                  open: () => read(context.path),
                  chat: sendRemote ? () => sendRemote(context.path) : undefined,
                  side: () => read(context.path, true),
                }),
            ...(context.path
              ? {
                  cut: () =>
                    clipboard({
                      op: "move",
                      path: context.path,
                      folder: context.folder,
                    }),
                  copy: () =>
                    clipboard({
                      op: "copy",
                      path: context.path,
                      folder: context.folder,
                    }),
                  name: () => void navigator.clipboard.writeText(base(context.path)).catch(handle),
                  duplicate: () => setAction("copy", context.path, context.folder),
                  rename: () => setAction("move", context.path, context.folder),
                  trash: () => setAction("trash", context.path, context.folder),
                  relative: () =>
                    void navigator.clipboard
                      .writeText(context.path)
                      .catch(handle),
                }
              : {}),
            ...(clip
              ? {
                  paste: () =>
                    paste(context.folder ? context.path : parent(context.path)),
                }
              : {}),
            path: () =>
              void navigator.clipboard
                .writeText(
                  context.path ? join(peer.root, context.path) : peer.root,
                )
                .catch(handle),
          }).map((action) => (
            <button
              key={action.label}
              onClick={() => {
                contextAt(undefined);
                action.run();
              }}
            >
              {action.label}
            </button>
          ))}
        </Nearby>
      )}
    </div>
  );
  const editor = (
    <div className="ssh-work rs-center">
      <ResearchTabs
        layout={{ ...layout, sidebar }}
        showSidebar={showSidebar}
        actions={
          <>
            {active.length > 0 && (
              <button
                className="rs-global-runtime ssh-status"
                title={tr("Running", "运行中") + " · " + active.length}
                onClick={() => show(active[0])}
              >
                <Activity size={14} />{active.length}
              </button>
            )}
            {kernels.length > 0 && (
              <button
                className="rs-global-runtime ssh-status"
                title={tr("Kernels", "内核") + " · " + kernels.length}
                onClick={(e) => showMenu(e.currentTarget, "kernels")}
              >
                <Cpu size={14} />{kernels.length}
              </button>
            )}
            <button
              className="rs-icon ssh-disconnect"
              aria-label={tr("Disconnect", "断开连接")}
              title={tr("Disconnect", "断开连接") + " · " + hostLabel(peer) + " · " + peer.root}
              onClick={() => confirm(true)}
            >
              <Unplug size={15} />
            </button>
          </>
        }
        update={update}
        nameOf={base}
        chatFiles={sharing ? (paths) => desk.sendToChat(remoteFileClip(chatHost, paths)) : undefined}
        shareTarget={() => undefined}
        reveal={reveal}
      />
      <WorkspacePanes remote={chatHost} layout={layout} update={update} storageKey={layoutKey}>
        {({ path: file, active, close }) =>
          file ? (
            <ResearchDocument
              key={file + ":" + peer.view_id}
              path={file}
              prefix={prefix}
              library={storageKey}
              folderKey={peer.id}
              remote={remote}
              activePane={visible && active}
              closePane={close}
              revealInTree={reveal}
              onSelection={active ? setSelection : () => {}}
              openFile={read}
              onTexOutput={(tex, pdf) => {
                syncTree();
                S((old) =>
                  old.tabs.some((t) => t.path === tex)
                    ? pairTexTabs(old, tex, pdf, base(tex), true)
                    : old,
                );
              }}
              reload={() => {
                tick((n) => n + 1);
                void listing(parent(file)).catch(handle);
              }}
              onRemoteEdit={() => tick((n) => n + 1)}
              visitRun={(id, inline) => visitRun(file, id, inline)}
              configureRuntime={(req) => {
                choose(req.family);
                setOverride("");
                setFileTarget(file);
                showMenu(document.activeElement as HTMLElement, "file");
              }}
            />
          ) : (
            <div className="rs-empty-editor">
              <ThemeBackdrop />
              <PaneClose close={close} corner />
              <div className="rs-welcome">
                <File size={23} />
                <p>
                  {tr(
                    "Double-click a file in the tree.",
                    "双击左侧目录中的文件打开。",
                  )}
                </p>
              </div>
            </div>
          )
        }
      </WorkspacePanes>
      {output === null || !jobs[output] ? (
        <div className="rs-bottom-strip">
          <button
            disabled={lost}
            onClick={() => run("terminal")}
            title={tr("Remote terminal", "远程终端") + " (Ctrl + `)"}
          >
            <Terminal size={14} />
            {tr("Terminal", "终端")}
            <ChevronDown size={11} className="rs-up" />
          </button>
          {Object.keys(jobs).some((n) => n !== "") && (
            <button
              onClick={() =>
                show(
                  jobs[path] ? path : Object.keys(jobs).find((n) => n !== ""),
                )
              }
            >
              {tr("Output", "输出")}
            </button>
          )}
          <span className="rs-spacer" />
          <small title={hostLabel(peer)}>{hostLabel(peer)}</small>
        </div>
      ) : (
        <section className="rs-run-panel ssh-output" style={{ height }}>
          <div
            className="rs-sash"
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-label={tr("Panel height", "面板高度")}
            onKeyDown={(e) => {
              if (["ArrowUp", "ArrowDown"].includes(e.key)) {
                e.preventDefault();
                resize(
                  Math.max(110, height + (e.key === "ArrowUp" ? 20 : -20)),
                );
              }
            }}
            onPointerDown={(e) => {
              if (!canStartDrag(e)) return;
              const grip = e.currentTarget,
                start = e.clientY,
                panel = grip.parentElement,
                initial = panel.clientHeight;
              grip.setPointerCapture(e.pointerId);
              grip.onpointermove = (ev) =>
                resize(
                  Math.max(
                    110,
                    Math.min(
                      panel.parentElement.clientHeight - 90,
                      initial + start - ev.clientY,
                    ),
                  ),
                );
              grip.onlostpointercapture = () => {
                grip.onpointermove = null;
                localStorage.setItem(
                  scope + ":height",
                  String(panel.clientHeight),
                );
              };
            }}
          />
          <header role="tablist">
            <button
              role="tab"
              aria-selected={output === ""}
              onClick={() => run("terminal")}
            >
              {tr("Terminal", "终端")}
            </button>
            {Object.keys(jobs).some((k) => k !== "") && (
              <button
                role="tab"
                aria-selected={output !== ""}
                onClick={() =>
                  show(
                    jobs[path] && path
                      ? path
                      : Object.keys(jobs).find((n) => n !== ""),
                  )
                }
              >
                {tr("Output", "输出")}
              </button>
            )}
            {output !== "" && (
              <select
                aria-label={tr("Run history", "运行记录")}
                value={output}
                onChange={(e) => show(e.target.value)}
              >
                {Object.keys(jobs)
                  .filter(Boolean)
                  .map((n) => (
                    <option key={n} value={n}>
                      {n === "/packages" ? tr("Packages", "包管理") : n}
                    </option>
                  ))}
              </select>
            )}
            <span className="rs-spacer" />
            <small title={hostLabel(peer)}>{hostLabel(peer)}</small>
            {jobs[output].code !== null && (
              <small>Exit {jobs[output].code}</small>
            )}
            {jobs[output].code === null && (
              <SmallAction
                label={
                  stopRequested === output
                    ? tr("Force stop", "强制停止")
                    : tr("Stop", "停止")
                }
                onClick={() => {
                  call("stop", {
                    path: output,
                    force: stopRequested === output,
                  }).catch(handle);
                  requestStop(output);
                }}
              >
                <Square size={13} />
              </SmallAction>
            )}
            <SmallAction label="关闭" onClick={() => show(null)}>
              <X size={14} />
            </SmallAction>
          </header>
          {output === "" ? (
            <Shell
              handle={term}
              initial={jobs[""].text}
              send={(p) =>
                closing.current
                  ? Promise.resolve()
                  : call("input", p).catch(handle)
              }
            />
          ) : (
            <pre>{jobs[output].text}</pre>
          )}
        </section>
      )}
    </div>
  );
  const language = family === "jupyter" ? "python" : family;
  const spec = defaults[JSON.stringify([fileTarget, "spec"])] ?? defaults.spec;
  return (
    <>
      {treeSlot && createPortal(explorer, treeSlot)}
      {removing && visible && (
        <RuntimeRemoval
          remote={{ host: hostLabel(peer), submit: removeRuntime }}
          row={removing}
          cancel={() => setRemoving(undefined)}
          removed={() => setRemoving(undefined)}
        />
      )}
      <div hidden={!visible} className="ssh-layout">
        {(err || lost) && menu?.type !== "folder" && (
          <div role="alert" className="rs-error">
            {lost && err ? (
              <ConnectionError message={err} />
            ) : (
              sshHint(err) || err || tr("Disconnected", "已断开")
            )}
            {lost ? (
              <Button disabled={busy} onClick={() => void locked(reconnect)}>
                {tr("Reconnect", "重新连接")}
              </Button>
            ) : (
              <SmallAction label="关闭" onClick={() => fail("")}>
                <X size={14} />
              </SmallAction>
            )}
          </div>
        )}
        {confirmDisconnect && (
          <div className="rs-error">
            {storage.data.size
              ? tr(
                  "Closing this folder will discard its unsaved drafts and stop its processes. Continue?",
                  "关闭此工作目录会丢失未保存的草稿，并停止此目录的进程。继续吗？",
                )
              : tr(
                  "Close this remote folder and stop its processes?",
                  "关闭此远程工作目录并结束此目录的进程？",
                )}
            <Button disabled={busy} onClick={() => void locked(disconnect)}>
              {storage.data.size
                ? tr("Discard & disconnect", "放弃修改并断开")
                : tr("Disconnect", "断开连接")}
            </Button>
            <Button onClick={() => confirm(false)}>
              {tr("Cancel", "取消")}
            </Button>
          </div>
        )}
        {editor}
      </div>
      {menu && !removing && !["disconnect", "reconnect", "terminal"].includes(menu.type) && (
        <Nearby floating
          anchor={menu.anchor}
          close={dismiss}
          label={hostLabel(peer)}
          className="ssh-pop"
        >
          <NearbyTitle><strong>{hostLabel(peer)}</strong></NearbyTitle>
          {menu.type === "folder" ? (
            <>
              <FolderPicker
                peer={peer}
                open={changeFolder}
                disabled={busy || lost}
                warning={err}
                clear={() => fail("")}
                preserve={
                  !!(
                    storage.data.size ||
                    kernels.length ||
                    Object.values(jobs).some((j: Row) => j.code === null)
                  )
                }
              />
              <label className="ssh-share">
                <input
                  type="checkbox"
                  checked={sharing}
                  disabled={busy || lost}
                  onChange={(e) => {
                    const allow = e.target.checked;
                    void locked(async () => {
                      await call("ai-access", { allow });
                      share(allow);
                      change({
                        ...peer,
                        ai_read: allow,
                        options: { ...peer.options, ai_read: allow },
                      });
                    });
                  }}
                />
                {tr(
                  "AI can read this remote folder",
                  "允许 AI 读取此远程文件夹",
                )}
              </label>
            </>
          ) : menu.type === "kernels" ? (
            kernels.map((n) => (
              <div key={n} className="ssh-session">
                <Button onClick={() => read(n)}>{n}</Button>
                <Button
                  onClick={() =>
                    void locked(async () => {
                      await call("kernel", { path: n, action: "shutdown" });
                      refresh((i) => i + 1);
                      dismiss();
                    })
                  }
                >
                  {tr("Shut down", "关闭内核")}
                </Button>
              </div>
            ))
          ) : (
            <>
              {fileScope ? (
                <small>{fileTarget}</small>
              ) : (
                <select
                  value={family}
                  aria-label={tr("Language", "语言")}
                  onChange={(e) => {
                    choose(e.target.value);
                    setOverride("");
                  }}
                >
                  {Object.entries({
                    ...languageNames,
                    ...(menu.type === "packages"
                      ? {}
                      : { jupyter: "Jupyter", quarto: "Quarto" }),
                  }).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
              <label>
                {family === "jupyter"
                  ? tr("Python environment", "Python 环境")
                  : tr("Remote runtime", "远程运行环境")}
                <select
                  value={runtime(family)}
                  onChange={(e) => setRuntime(language, e.target.value)}
                >
                  {!runtime(family) && (
                    <option value="">{tr("Not detected", "未检测到")}</option>
                  )}
                  {runtime(family) &&
                    !items.some(
                      (i) =>
                        i.family === language && i.path === runtime(family),
                    ) && <option>{runtime(family)}</option>}
                  {items
                    .filter((i) => i.family === language)
                    .map((i) => (
                      <option key={i.path} value={i.path}>
                        {i.label} · {i.path}
                      </option>
                    ))}
                </select>
              </label>
              {runtime(family) && (
                <div className="ssh-runtime-path">
                  <code>{runtime(family)}</code>
                  <RemoveRuntimeButton
                    row={{ removal: { kind: "runtime" } }}
                    disabled={busy}
                    onClick={() => locked(async () => {
                      const executable = runtime(family);
                      const removal = await call("environment-info", { executable });
                      setRemoving({ executable, language, removal, view: peer.view_id });
                    })}
                  />
                </div>
              )}
              {!!defaults.hidden?.[language]?.length && (
                <details>
                  <summary>{tr("Removed runtimes", "已移除的运行环境")}</summary>
                  {defaults.hidden[language].map((p: string) => (
                    <div key={p} className="ssh-runtime-path">
                      <code>{p}</code>
                      <Button onClick={() => setRuntime(language, p)}>{tr("Restore", "恢复")}</Button>
                    </div>
                  ))}
                </details>
              )}
              {family === "jupyter" && (
                <>
                  <label>
                    {tr("Jupyter kernel", "Jupyter 内核")}
                    <select
                      value={spec?.executable === specExe ? spec.name : ""}
                      onChange={(e) => {
                        const match = specs.find(
                          (i) => i.name === e.target.value,
                        );
                        setRuntime("spec", {
                          name: "",
                          ...match,
                          executable: specExe,
                        });
                      }}
                    >
                      <option value="">Python · ipykernel</option>
                      {specs
                        .filter(
                          (s) =>
                            s.name !== "python3" ||
                            !["python", "python3", specExe].includes(s.binary),
                        )
                        .map((s) => (
                          <option key={s.name} value={s.name}>
                            {s.label} · {s.name}
                          </option>
                        ))}
                    </select>
                  </label>
                  {specError && <small role="alert">{specError}</small>}
                  {fileScope && kernels.includes(fileTarget) && (
                    <small>
                      {tr(
                        "Restart the kernel to apply a new environment.",
                        "更换环境后请重启内核。",
                      )}
                    </small>
                  )}
                </>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setRuntime(
                    language,
                    peer.system === "windows"
                      ? override.trim().replaceAll("\\", "/")
                      : override.trim(),
                  );
                  setOverride("");
                }}
              >
                <input
                  placeholder={tr(
                    "Absolute executable path…",
                    "运行程序的绝对路径…",
                  )}
                  value={override}
                  onChange={(e) => setOverride(e.target.value)}
                />
                <Button
                  type="submit"
                  disabled={
                    peer.system === "windows"
                      ? !windowsPath.test(override.trim())
                      : !override.trim().startsWith("/")
                  }
                >
                  {tr("Use this path", "使用此路径")}
                </Button>
              </form>
              {menu.type === "packages" &&
                (["python", "r", "julia", "wolfram"].includes(family) ? (
                  <Button
                    disabled={busy || !runtime(family)}
                    onClick={() => run("packages")}
                  >
                    {tr("List installed packages", "列出已安装的包")}
                  </Button>
                ) : (
                  <Button onClick={() => run("terminal")}>
                    {tr("Manage in remote terminal", "在远程终端管理")}
                  </Button>
                ))}
              <Button onClick={detect}>{tr("Detect again", "重新检测")}</Button>
            </>
          )}
        </Nearby>
      )}
    </>
  );
}

function FolderPicker({
  peer,
  open,
  disabled,
  warning,
  clear,
  preserve,
}: {
  peer: Row;
  open: (folder: string, alongside?: boolean) => void;
  disabled: boolean;
  warning: string;
  clear: () => void;
  preserve: boolean;
}) {
  const [name, setName] = useState<string>(peer.root);
  const [dir, setDir] = useState<Row>();
  const [filter, setFilter] = useState("");
  const [error, fail] = useState("");
  const [loading, pending] = useState(false);
  const request = useRef(0);
  async function browse(folder: string) {
    const ticket = ++request.current;
    clear();
    pending(true);
    setName(folder);
    fail("");
    try {
      const value = await command(peer, "browse", { folder });
      if (ticket !== request.current) return;
      setDir(value);
      setFilter("");
      setName(value.root);
    } catch (e) {
      if (ticket === request.current) fail(e.message);
    } finally {
      if (ticket === request.current) pending(false);
    }
  }
  useEffect(() => {
    if (!disabled) void browse(peer.root);
    return () => {
      request.current++;
    };
  }, [peer.session]);
  const matches =
    dir?.folders.filter((f: string) =>
      f.toLowerCase().includes(filter.toLowerCase()),
    ) || [];
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!loading && !disabled && name.trim()) open(name);
      }}
    >
      <label>
        {tr("Remote folder", "远程目录")}
        <input
          value={name}
          data-initial-focus
          required
          onChange={(e) => {
            request.current++;
            pending(false);
            clear();
            fail("");
            setName(e.target.value);
          }}
        />
      </label>
      <div className="ssh-picker-actions">
        <Button
          type="button"
          disabled={disabled}
          onClick={() => void browse("~")}
        >
          {tr("Home", "主目录")}
        </Button>
        <Button
          type="button"
          disabled={disabled}
          onClick={() => void browse(peer.root)}
        >
          {tr("Current", "当前目录")}
        </Button>
        {name !== dir?.root && (
          <Button
            type="button"
            disabled={disabled || !name || loading}
            onClick={() => void browse(name)}
          >
            {loading
              ? tr("Loading…", "载入中…")
              : tr("Browse path", "浏览路径")}
          </Button>
        )}
      </div>
      {(error || warning) && (
        <div role="alert">{sshHint(error || warning) || error || warning}</div>
      )}
      {dir && name === dir.root && (
        <>
          {dir.drives?.length > 0 && (
            <select
              aria-label={tr("Drive", "磁盘")}
              value={
                dir.drives.find((d: string) =>
                  dir.root.toLowerCase().startsWith(d.toLowerCase()),
                ) || ""
              }
              onChange={(e) => void browse(e.target.value)}
            >
              <option value="" disabled>
                {tr("Select drive", "选择磁盘")}
              </option>
              {dir.drives.map((drive: string) => (
                <option key={drive} value={drive}>
                  {drive}
                </option>
              ))}
            </select>
          )}
          {dir.folders.length > 12 && (
            <input
              type="search"
              placeholder={tr("Filter folders", "筛选文件夹")}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          )}
          <div className="ssh-folder-list" key={dir.root}>
            {dir.parent !== name && (
              <button
                type="button"
                title={dir.parent}
                onClick={() => void browse(dir.parent)}
              >
                <FolderOpen size={14} />
                {tr("Parent folder", "上一级目录")}
              </button>
            )}
            {matches.slice(0, 200).map((f: string) => (
              <button
                type="button"
                key={f}
                title={f}
                onClick={() =>
                  void browse(
                    dir.root.endsWith("/") ? dir.root + f : join(dir.root, f),
                  )
                }
              >
                <Folder size={14} />
                {f}
              </button>
            ))}
            {matches.length > 200 && (
              <small>
                {tr("Filter for more results", "输入名称查看更多结果")}
              </small>
            )}
          </div>
        </>
      )}
      {preserve && (
        <small>
          {tr(
            "This workspace will stay open with its drafts and processes.",
            "已有终端、内核或草稿，原工作目录会保留。",
          )}
        </small>
      )}
      <div className="ssh-picker-actions">
        {!preserve && (
          <Button
            type="button"
            disabled={disabled || loading || !name.trim()}
            onClick={() => open(name, true)}
          >
            {tr("Open alongside", "并列打开")}
          </Button>
        )}
        <Button
          primary
          type="submit"
          disabled={disabled || loading || !name.trim()}
        >
          {preserve && name !== peer.root
            ? tr("Open alongside", "并列打开")
            : tr("Open folder", "打开文件夹")}
        </Button>
      </div>
    </form>
  );
}

export default function RemoteWorkspace(props: Props) {
  return props.peer ? (
    <Remote key={props.peer.root} {...props} />
  ) : props.menu ? (
    <Connect {...props} />
  ) : null;
}
