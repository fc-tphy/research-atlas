import { ApprovalScope } from "./ApprovalScope";
import { treeLevel } from "./treeLevel";
import { WebsiteRequest } from "./WebsiteRequest";
import React, { useCallback, useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  FolderOpen,
  FolderPlus,
  ExternalLink,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { ActionRequest } from "./ActionPermissions";
import { api } from "./shared";
import { currentLanguage, t } from "./locale";

function scopeLabel(pid: string, scope: string, fallback: string) {
  if (scope === "conversation") return currentLanguage() === "zh" ? "本次对话" : "This chat";
  if (scope === "permanent") return "永久（所有模块）";
  if (scope !== "project" || !pid?.startsWith("@")) return fallback;
  if (pid.startsWith("@writing:")) return "仅当前稿件";
  if (pid.startsWith("@learning:")) return "仅当前探索项目";
  return "仅当前模块";
}

export function openFileAccess(path: unknown = "") {
  window.dispatchEvent(
    new CustomEvent("atlas:open-file-access", {
      detail: typeof path === "string" ? path : "",
    }),
  );
}
export function moduleLocationData(pid: string) {
  return {
    externalOnly: true,
    root: "",
    folder_key: pid,
    files: [],
    ai_files: { revision: 0, default: "none", rules: {} },
    project: {
      id: pid,
      title: t(
        {
          literature: "文献",
          writing: "写作",
          learning: "探索",
          research: "研究",
        }[pid.slice(1).split(":")[0]],
      ),
    },
  };
}
const scopes = [
  ["once", "仅这一次"],
  ["conversation", "本次对话"],
  ["project", "仅当前课题"],
  ["permanent", "永久"],
];
const modeFor = (read: boolean, write: boolean) =>
  read ? (write ? "write" : "read") : write ? "write_only" : "none";
const mayRead = (mode: string) => mode === "read" || mode === "write";
const mayWrite = (mode: string) => mode === "write_only" || mode === "write";
type Node = { path: string; name: string; dir: boolean; grant?: any };
const endName = (path: string) => path.split("/").filter(Boolean).pop() || path;

export function LocationRequest({ request, id, method, done, fail }: any) {
  const [scope, setScope] = useState("once");
  const [busy, setBusy] = useState(false);
  const download = method === "request_file_download";
  const native =
    method === "item/commandExecution/requestApproval" ||
    method === "item/fileChange/requestApproval";
  async function decide(allow: boolean) {
    setBusy(true);
    try {
      if (download && allow)
        await api(
          "research-space/download-requests/" + id + "/choose",
          "PUT",
          { scope },
        );
      else if (!allow || native)
        await api("approvals/" + id, "POST", {
          decision: allow ? "accept" : "decline",
          scope: allow ? scope : "once",
        });
      else
        await api(
          "research-space/" +
            encodeURIComponent(request.project) +
            "/location-requests/" +
            id,
          "PUT",
          {
            folder_key: request.folder,
            mode: request.mode,
            scope: scope === "all_chats" ? "permanent" : scope,
          },
        );
      window.dispatchEvent(new Event("atlas:approval-change"));
      done();
    } catch (e) {
      fail(e.message);
    } finally {
      setBusy(false);
    }
  }
  if (method === "agent_action") return <ActionRequest {...{request,id,done,fail}} />;
  if (method === "website_access") return <WebsiteRequest {...{request,id,done,fail}} />;
  return (
    <section className="rs-request">
      <strong role="status">
        {t(
          native
            ? method === "item/fileChange/requestApproval"
              ? "请求更改文件"
              : "请求运行命令"
            : download
              ? "下载文件"
              : request.mode === "write"
                ? "请求读写"
                : request.mode === "read"
                  ? "请求读取"
                  : "请求写入",
        )}
      </strong>
      {(request.path || request.filename) && (
        <code
          className="rs-request-path"
          title={request.path || request.filename}
        >
          <b>{endName(request.path || request.filename)}</b>
          {request.path && request.path !== "/" && (
            <small>
              {request.path.slice(0, request.path.lastIndexOf("/")) || "/"}
            </small>
          )}
        </code>
      )}
      {request.url && (
        <span className="rs-request-url" title={request.url}>
          {request.url}
        </span>
      )}
      {request.reason && <span>{request.reason}</span>}
      {!request.reason && request.task && <span>{request.task}</span>}
      {request.command && (
        <details>
          <summary>{t("查看命令")}</summary>
          <pre>{request.command}</pre>
        </details>
      )}
      {scope !== "once" && (download || native) && <small>
        {download
          ? (currentLanguage() === "zh" ? "同一网址和文件名将保存到所选目录，保留同名文件。" : "Reuse this folder for the same URL and filename. Existing files are kept.")
          : (currentLanguage() === "zh" ? "仅记住当前工作区内相同的操作。" : "Only matching operations in this workspace are remembered.")}
      </small>}
      <div>
        <ApprovalScope value={scope} onChange={setScope} disabled={busy}
          project={download || native ? undefined : t(scopeLabel(request.project, "project", "仅当前课题"))}
        />
        <button
          className="rs-request-allow"
          disabled={busy}
          onClick={() => decide(true)}
        >
          {t(download ? "选择保存位置…" : "允许")}
        </button>
        <button disabled={busy} onClick={() => decide(false)}>
          {t("拒绝")}
        </button>
      </div>
    </section>
  );
}

function Branch({
  node,
  rootGrant,
  level,
  expanded,
  toggle,
  select,
  selected,
  childrenByKey,
  rootPath,
}: any) {
  const key = (rootGrant?.id || "project") + ":" + node.path;
  const open = expanded.has(key),
    label = node.name;
  const Tag = node.dir ? (open ? FolderOpen : Folder) : File;
  return (
    <li
      role="treeitem"
      aria-level={level}
      aria-selected={selected === key}
      aria-label={label}
      aria-expanded={node.dir ? open : undefined}
    >
      <div
        className={"rs-grant-row" + (selected === key ? " selected" : "")}
        {...treeLevel(level - 1, 4)}
      >
        {node.dir ? (
          <button
            aria-label={t(open ? "折叠 {name}" : "展开 {name}", {
              name: label,
            })}
            onClick={() => toggle(node, rootGrant, key)}
          >
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : (
          <i />
        )}
        <button
          title={node.path || rootPath}
          onClick={() => select(node, rootGrant, key)}
        >
          <Tag size={14} />
          <span>{label}</span>
          {level === 1 && rootGrant && (
            <small>
              {t(
                rootGrant.used
                  ? "已使用"
                  : rootGrant.scope === "permanent" && !rootGrant.all_modules
                    ? "永久（研究模块）"
                    : scopeLabel(
                        rootGrant.project,
                        rootGrant.scope,
                        scopes.find((s) => s[0] === rootGrant.scope)?.[1],
                      ),
              )}
              {rootGrant.conversation_title && " · " + rootGrant.conversation_title}
            </small>
          )}
        </button>
      </div>
      {node.dir && open && (
        <ul role="group">
          {(childrenByKey[key] || []).map((n) => (
            <Branch
              key={n.path}
              {...{
                node: n,
                rootGrant,
                level: level + 1,
                expanded,
                toggle,
                select,
                selected,
                childrenByKey,
                rootPath,
              }}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export default function ResearchAccessPanel({
  prefix,
  data,
  initial,
  active = true,
  close,
  changed,
  detached = false,
}: any) {
  const [locations, setLocations] = useState<any[]>([]);
  const [chatMode, setChatMode] = useState("");
  const [grants, setGrants] = useState(data.ai_files),
    [error, setError] = useState("");
  const [expanded, setExpanded] = useState(new Set<string>(["project:"])),
    [branches, setBranches] = useState<any>({});
  const [selected, selectKey] = useState("project:"),
    [selectedNode, setNode] = useState<Node>({ path: "", name: "", dir: true });
  const [rootGrant, setRootGrant] = useState<any>(null),
    [adding, setAdding] = useState(false);
  const [scope, setScope] = useState("project"),
    [mode, setMode] = useState("read"),
    [busy, setBusy] = useState(false);
  const keyQuery = "?folder_key=" + encodeURIComponent(data.folder_key);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const v = await api(
        prefix + "/locations" + keyQuery,
        "GET",
        undefined,
        signal,
      );
      if (signal?.aborted) return;
      setLocations(v.locations);
      setChatMode(v.chat_mode);
      setGrants((current) =>
        current.revision < v.ai_files.revision ? v.ai_files : current,
      );
    },
    [prefix, keyQuery],
  );
  useEffect(() => {
    if (!active) return;
    const control = new AbortController();
    let timer;
    async function poll() {
      try {
        await refresh(control.signal);
      } catch (e) {
        if (!control.signal.aborted) setError(e.message);
      }
      if (!control.signal.aborted) timer = setTimeout(poll, 2100);
    }
    poll();
    return () => {
      control.abort();
      clearTimeout(timer);
    };
  }, [refresh, active]);
  useEffect(() => {
    setGrants((current) =>
      current.revision < data.ai_files.revision ? data.ai_files : current,
    );
  }, [data.ai_files]);
  useEffect(() => {
    if (initial === null) return;
    setNode({
      path: initial,
      name: endName(initial || data.root),
      dir: initial === "",
    });
    selectKey("project:" + initial);
    setRootGrant(null);
    setAdding(false);
    if (!initial) return;
    let active = true;
    (async () => {
      let parent = "";
      for (const part of initial.split("/").slice(0, -1)) {
        parent = (parent ? parent + "/" : "") + part;
        const key = "project:" + parent,
          rows = await api(
            prefix + "/tree" + keyQuery + "&path=" + encodeURIComponent(parent),
          );
        if (!active) return;
        setBranches((old) => ({ ...old, [key]: rows }));
        setExpanded((old) => new Set(old).add(key));
      }
    })().catch((e) => active && setError(e.message));
    return () => {
      active = false;
    };
  }, [initial, prefix, data.root]);
  if (initial === null) return null;
  const projectRoot = { path: "", name: endName(data.root), dir: true };
  const record =
    rootGrant &&
    (locations.find(
      (g) => g.id === rootGrant.id && g.path === selectedNode.path,
    ) ||
      locations.find((g) => g.path === selectedNode.path && !g.used &&
        g.conversation === rootGrant.conversation));
  const ext = !!rootGrant || adding;
  const locked = record?.used || (record?.scope === "once" && !!record.request);
  let target = selectedNode.path;
  let inherited = grants.default;
  while (target) {
    if (grants.rules[target]) {
      inherited = grants.rules[target];
      break;
    }
    target = target.split("/").slice(0, -1).join("/");
  }
  const current = ext ? mode : inherited;
  function select(node, grant, key) {
    setNode(node);
    setRootGrant(grant);
    selectKey(key);
    setAdding(false);
    setError("");
    if (grant) {
      const overlaps = locations.filter(
        (g) =>
          !g.used && g.conversation === grant.conversation &&
          (g.path === node.path ||
            (g.directory && node.path.startsWith(g.path + "/"))),
      );
      overlaps.sort(
        (a, b) =>
          b.path.length - a.path.length ||
          scopes.findIndex((s) => s[0] === a.scope) -
            scopes.findIndex((s) => s[0] === b.scope),
      );
      const rule = grant.path === node.path ? grant : overlaps[0] || grant;
      setScope(
        rule.scope === "permanent" && !rule.all_modules
          ? "research"
          : rule.scope,
      );
      setMode(rule.mode);
    }
  }
  async function toggle(node, grant, key) {
    if (expanded.has(key)) {
      setExpanded((old) => {
        const next = new Set(old);
        next.delete(key);
        return next;
      });
      return;
    }
    try {
      const route = grant
        ? "/locations/tree" +
          keyQuery +
          "&ident=" +
          grant.id +
          "&path=" +
          encodeURIComponent(node.path)
        : "/tree" + keyQuery + "&path=" + encodeURIComponent(node.path);
      const rows = await api(prefix + route);
      setBranches((old) => ({ ...old, [key]: rows }));
      setExpanded((old) => new Set(old).add(key));
    } catch (e) {
      setError(e.message);
    }
  }
  async function act(work) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function saveLocal(value) {
    return act(async () => {
      setGrants(
        await api(prefix + "/file-access", "PATCH", {
          folder_key: data.folder_key,
          revision: grants.revision,
          path: selectedNode.path,
          mode: value,
        }),
      );
      changed();
    });
  }
  async function pick(file = false) {
    await act(async () => {
      const r = await api(
        file
          ? "research-space/choose-runtime-file"
          : "research-space/environments/choose-folder",
        "POST",
        {},
      );
      if (!r.cancelled) {
        setAdding(true);
        setRootGrant(null);
        setNode({ path: r.path, name: endName(r.path), dir: !file });
        selectKey("");
        setMode("read");
        setScope("project");
      }
    });
  }
  function saveExternal(remove = false) {
    return act(async () => {
      const g = await api(prefix + "/locations", "PUT", {
        folder_key: data.folder_key,
        id: record?.id,
        parent_id: !record && scope === "conversation" ? rootGrant?.id : undefined,
        path: selectedNode.path,
        scope: scope === "research" ? "permanent" : scope,
        all_modules: scope !== "research",
        mode,
        remove,
      });
      await refresh();
      if (remove) select(projectRoot, null, "project:");
      else
        select(
          { path: g.path, name: endName(g.path), dir: g.directory },
          g,
          g.id + ":" + g.path,
        );
    });
  }
  const childrenByKey = { ...branches, "project:": data.files };
  const tree = (node, grant) => (
    <Branch
      key={grant?.id || "project"}
      {...{
        node,
        rootGrant: grant,
        level: 1,
        expanded,
        toggle,
        select,
        selected,
        childrenByKey,
        rootPath: data.root,
      }}
    />
  );
  return (
    <section
      className="rs-grants"
      id="research-file-access"
      aria-label={t("AI 文件权限")}
    >
      {detached && (
        <header>
          <ShieldCheck size={15} />
          <strong>{t("AI 文件权限")}</strong>
          <small className="rs-grant-project" title={data.project.title}>
            {data.project.title}
          </small>
          <button title={t("关闭")} aria-label={t("关闭")} onClick={close}>
            <X size={15} />
          </button>
        </header>
      )}
      {detached && chatMode && (
        <label
          className="rs-chat-access"
          title={t("应用于所有模块和连接，从下一轮对话生效。")}
        >
          <span>{t("对话权限（所有模块）")}</span>
          <select
            disabled={busy}
            value={chatMode}
            onChange={(event) => {
              const chat_mode = event.currentTarget.value;
              act(async () =>
                setChatMode(
                  (await api("ai-permissions", "PATCH", { chat_mode }))
                    .chat_mode,
                ),
              );
            }}
          >
            {chatMode === "legacy" && (
              <option disabled value="legacy">
                {t("沿用已有对话设置")}
              </option>
            )}
            <option value="discuss">{t("只读")}</option>
            <option value="agent">{t("工作区读写")}</option>
          </select>
        </label>
      )}
      <div className="rs-grant-top">
        <strong>{t("位置")}</strong>
        <button onClick={() => pick(true)} disabled={busy}>
          <File size={14} />
          {t("添加文件…")}
        </button>
        <button onClick={() => pick()} disabled={busy}>
          <FolderPlus size={14} />
          {t("添加文件夹…")}
        </button>
        {!detached && (
          <button
            title={t("在独立窗口打开")}
            aria-label={t("在独立窗口打开")}
            onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.set("researchAccess", data.project.id);
              url.searchParams.set("folder", data.folder_key);
              url.hash = data.externalOnly
                ? data.project.id.slice(1).split(":")[0]
                : "research";
              const width = Math.min(440, screen.availWidth);
              const left = Math.round(
                window.screenX + Math.max(0, window.outerWidth - width),
              );
              const popup = window.open(
                url,
                "atlas-permissions-" + data.project.id,
                "popup=yes,resizable=yes,width=" +
                  width +
                  ",height=" +
                  Math.min(760, screen.availHeight) +
                  ",left=" +
                  left +
                  ",top=" +
                  Math.round(window.screenY),
              );
              if (popup) {
                popup.focus();
                close();
              } else setError(t("请允许 Atlas 打开此窗口"));
            }}
          >
            <ExternalLink size={14} />
          </button>
        )}
      </div>
      <div
        className="rs-grant-browser"
        data-adding={adding}
        data-empty={data.externalOnly && !locations.length}
      >
        <ul
          className="rs-grant-tree"
          role="tree"
          aria-label={t("文件权限目录")}
        >
          {!data.externalOnly && tree(projectRoot, null)}
          {locations.map((g) =>
            tree({ path: g.path, name: endName(g.path), dir: g.directory }, g),
          )}
        </ul>
        {data.externalOnly && !ext && (
          <div className="rs-grant-hint">
            {locations.length === 0 && (
              <FolderOpen size={26} strokeWidth={1.5} />
            )}
            <p>
              {t(
                locations.length
                  ? "选择位置以调整或移除权限。"
                  : "未授权本地位置。AI 需要访问时会在对话中询问。",
              )}
            </p>
          </div>
        )}
      </div>
      {(!data.externalOnly || ext) && (
        <div className="rs-grant-settings">
          {rootGrant?.conversation_title && <small>{rootGrant.conversation_title}</small>}
          <code title={selectedNode.path || data.root}>
            {ext
              ? selectedNode.path
              : [data.root, selectedNode.path].filter(Boolean).join("/")}
          </code>
          <fieldset disabled={busy || locked}>
            <legend>{t("AI 文件权限")}</legend>
            {[
              ["读取", mayRead(current)],
              ["写入", mayWrite(current)],
            ].map(([name, value]) => (
              <label key={String(name)}>
                <input
                  type="checkbox"
                  checked={Boolean(value)}
                  onChange={(e) => {
                    const val = modeFor(
                      name === "读取" ? e.target.checked : mayRead(current),
                      name === "写入" ? e.target.checked : mayWrite(current),
                    );
                    if (ext) setMode(val);
                    else saveLocal(val);
                  }}
                />
                {t(name)}
              </label>
            ))}
          </fieldset>
          {!ext && selectedNode.path && (
            <button
              disabled={!grants.rules[selectedNode.path] || busy}
              onClick={() => saveLocal("inherit")}
            >
              {t("继承上级权限")}
            </button>
          )}
          {ext && (
            <>
              <label className="permission-row">
                <span>{t("授权期限")}</span>
                <select
                  disabled={locked || busy}
                  value={scope}
                  onChange={(e) => setScope(e.target.value)}
                >
                  {rootGrant?.scope === "permanent" &&
                    !rootGrant.all_modules && (
                      <option value="research">{t("永久（研究模块）")}</option>
                    )}
                  {scopes.filter(([v]) => v !== "conversation" || !!rootGrant?.conversation).map(([v, s]) => (
                    <option key={v} value={v}>
                      {t(scopeLabel(data.project.id, v, s))}
                    </option>
                  ))}
                </select>
              </label>
              <div className="rs-grant-actions">
                <button
                  disabled={busy || locked}
                  onClick={() => saveExternal()}
                >
                  {t("保存")}
                </button>
                {record && (
                  <button
                    title={t("移除授权")}
                    onClick={() => saveExternal(true)}
                  >
                    <Trash2 size={13} />
                    {t("移除授权")}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {error && <p role="alert">{t(error)}</p>}
    </section>
  );
}
