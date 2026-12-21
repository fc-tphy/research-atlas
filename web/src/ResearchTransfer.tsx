import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowUpToLine,
  ArrowDownToLine,
  Folder,
  ChevronUp,
  X,
  Check,
} from "lucide-react";
import { api, Button, type Row } from "./shared";
import { Nearby, NearbyTitle, atButton } from "./Nearby";
import { base, parent, join, tr } from "./writingUtils";
import { hostLabel, type Host } from "./ResearchMachines";

type Item = { path: string; stamp?: string };
type Selection = { items: Item[]; peer?: Host };
type Copy = Selection & {
  peer: Host;
  direction: "upload" | "download";
  target: string;
  name?: string;
  picker?: "destination" | "file" | "folder";
};
type Choice = Selection & { anchor: ReturnType<typeof atButton> };
type Bridge = {
  drag: React.MutableRefObject<Selection | null>;
  ask: (request: Choice) => void;
  start: (request: Copy) => void;
  finished?: Copy;
};
const Context = createContext<Bridge | null>(null);
export const useTransfers = () => useContext(Context);
function transferError(message: string) {
  if (/Destination already exists|File exists/.test(message))
    return tr(
      "Name already in use. Choose another name or folder.",
      "目标已存在同名项目，请更换名称或目录。",
    );
  if (/Transfer in progress/.test(message))
    return tr("A transfer is already running.", "此工作目录正在传输。");
  if (/Transfer canceled/.test(message))
    return tr("Transfer canceled", "传输已取消");
  if (/Transfer verification failed/.test(message))
    return tr(
      "File verification failed. The copy was discarded.",
      "文件校验失败，已丢弃未完成的副本。",
    );
  if (/Source changed/.test(message))
    return tr(
      "The source changed. Refresh and try again.",
      "源文件已更改，请刷新后重试。",
    );
  if (/Open a local project/.test(message))
    return tr("Open a local project first.", "请先在本机打开一个课题。");
  if (/File links|symbolic link/.test(message))
    return tr(
      "Links cannot be copied. Select the original file.",
      "无法传输链接，请选择原文件。",
    );
  if (/Permission denied|Access is denied/.test(message))
    return tr(
      "No access to the file or folder.",
      "没有读写该文件或目录的权限。",
    );
  return message;
}
const post = (peer: Host, op: string, body: Row = {}) =>
  api("remote/command", "POST", {
    session: peer.session,
    view_id: peer.view_id,
    op,
    ...body,
  });
function Destination({
  choice,
  peers,
  local,
  start,
  close,
}: {
  choice: Choice;
  peers: Host[];
  local?: Row;
  start: (request: Copy) => void;
  close: () => void;
}) {
  const upload = !choice.peer;
  const [id, setId] = useState((choice.peer || peers[0])?.id);
  const peer = peers.find((p) => p.id === id);
  const [target, setTarget] = useState("");
  const [rows, setRows] = useState<string[]>([]);
  const [err, fail] = useState("");
  const [loading, wait] = useState(true);
  const [name, rename] = useState(base(choice.items[0].path));
  const title = upload
    ? tr("Upload to server", "上传到服务器")
    : tr("Download to Mac", "下载到本机");
  const root = upload ? peer?.root : local?.root;
  useEffect(() => {
    if (!peer || !root) return;
    let active = true;
    wait(true);
    fail("");
    setRows([]);
    const list = upload
      ? post(peer, "list", { path: target }).then((r) =>
          r.entries
            .filter((i: Row) => i.folder && !i.link)
            .map((i: Row) => i.name),
        )
      : api(
          "research-space/" +
            local.project.id +
            "/tree?" +
            new URLSearchParams({ folder_key: local.folder_key, path: target }),
        ).then((r) => r.filter((i: Row) => i.dir).map((i: Row) => i.name));
    list
      .then((names) => {
        if (active) setRows(names);
      })
      .catch((e) => {
        if (active) fail(e.message);
      })
      .finally(() => {
        if (active) wait(false);
      });
    return () => {
      active = false;
    };
  }, [peer?.view_id, target, local?.folder_key]);
  if (!peer) return null;
  const one = choice.items.length === 1;
  function copy(outside = false) {
    close();
    start({
      items: choice.items,
      peer,
      direction: upload ? "upload" : "download",
      target: outside ? "" : target,
      name: one ? name : undefined,
      picker: outside ? "destination" : undefined,
    });
  }
  return (
    <Nearby floating
      anchor={choice.anchor}
      label={title}
      className="ssh-pop ssh-destination"
      close={close}
    >
      <NearbyTitle><strong>{title}</strong></NearbyTitle>
      {upload && peers.length > 1 ? (
        <select
          value={id}
          aria-label={tr("Server", "服务器")}
          onChange={(e) => {
            setId(e.target.value);
            setTarget("");
          }}
        >
          {peers.map((p) => (
            <option key={p.id} value={p.id}>
              {hostLabel(p)} · {p.root}
            </option>
          ))}
        </select>
      ) : (
        <small>{hostLabel(peer)}</small>
      )}
      {one ? (
        <label>
          {tr("Save as", "另存为")}
          <input value={name} onChange={(e) => rename(e.target.value)} />
        </label>
      ) : (
        <small>
          {tr("Selected", "已选")} · {choice.items.length}
        </small>
      )}
      <div className="ssh-target-path" dir="auto">
        {target ? join(root.replace(/\/$/, ""), target) : root}
      </div>
      <div className="ssh-folder-list" key={target}>
        {target && (
          <button onClick={() => setTarget(parent(target))}>
            <ChevronUp size={14} />
            {tr("Parent folder", "上一级目录")}
          </button>
        )}
        {rows.map((n) => (
          <button key={n} title={n} onClick={() => setTarget(join(target, n))}>
            <Folder size={14} />
            {n}
          </button>
        ))}
        {loading ? (
          <small>{tr("Loading…", "载入中…")}</small>
        ) : (
          !rows.length &&
          !err && <small>{tr("No subfolders", "没有子文件夹")}</small>
        )}
      </div>
      {err && <small role="alert">{err}</small>}
      <small>
        {tr(
          "Copies the saved version. Existing files are kept.",
          "复制已保存的版本，保留源文件，不覆盖同名文件。",
        )}
      </small>
      <div className="ssh-picker-actions">
        {!upload && (
          <Button onClick={() => copy(true)} disabled={one && !name.trim()}>
            {tr("Other folder…", "其他文件夹…")}
          </Button>
        )}
        <Button
          primary
          onClick={() => copy()}
          disabled={
            loading ||
            !!err ||
            (one && !name.trim()) ||
            (!upload && local?.readonly)
          }
        >
          {upload
            ? tr("Upload here", "上传到这里")
            : tr("Download here", "下载到这里")}
        </Button>
      </div>
    </Nearby>
  );
}
function TransferStatus({
  request,
  local,
  finish,
  clear,
}: {
  request: Copy;
  local?: Row;
  finish: (operation: Copy) => void;
  clear: () => void;
}) {
  const { peer, direction, items, picker } = request;
  const [job, update] = useState<Row>({ running: true });
  const [canceling, cancel] = useState(false);
  const alive = useRef(false);
  const started = useRef(false);
  const upload = direction === "upload";
  useEffect(() => {
    alive.current = true;
    const run = async () => {
      try {
        let next = await post(peer, "transfer", {
          project: local?.project?.id,
          folder_key: local?.folder_key,
          direction,
          picker,
          items: items.map(({ path, stamp }) => ({ path, stamp })),
          target: request.target,
          name: request.name,
        });
        if (next.cancelled) {
          if (alive.current) clear();
          return;
        }
        while (alive.current && next.running) {
          update(next);
          await new Promise((resolve) => setTimeout(resolve, 300));
          if (!alive.current) return;
          next = await post(peer, "transfer-status", { id: next.id });
        }
        if (!alive.current) return;
        update(next);
        if (next.completed) finish(request);
      } catch (e) {
        if (alive.current)
          update((old) => ({ ...old, running: false, error: e.message }));
      }
    };
    if (!started.current) {
      started.current = true;
      void run();
    }
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (job.running || job.error || job.skipped) return;
    const timer = setTimeout(clear, 4400);
    return () => clearTimeout(timer);
  }, [job]);
  const label = upload ? tr("Upload", "上传") : tr("Download", "下载");
  const file = job.path || items[0]?.path || "";
  const details = job.error
    ? transferError(job.error)
    : job.running && !job.id && picker
      ? tr("Choose a local location…", "请选择本机位置…")
      : (job.running ? tr("Copying", "正在复制") : tr("Complete", "已完成")) +
        " · " +
        (job.files || 0) +
        " " +
        tr("files", "个文件") +
        " · " +
        (job.bytes > 1048576
          ? (job.bytes / 1048576).toFixed(1) + " MiB"
          : (job.bytes || 0).toLocaleString() + " B");
  return (
    <section className="ssh-copy-status" role={job.error ? "alert" : "status"}>
      {!job.running && !job.error ? (
        <Check size={16} />
      ) : upload ? (
        <ArrowUpToLine size={16} />
      ) : (
        <ArrowDownToLine size={16} />
      )}
      <div>
        <strong title={hostLabel(peer) + " · " + file}>
          {label} · {base(file) || hostLabel(peer)}
        </strong>
        <small>{details}</small>
        {!!job.skipped && (
          <small>
            {tr(
              "Skipped generated or internal entries",
              "跳过环境、缓存或内部目录",
            )}{" "}
            · {job.skipped}
          </small>
        )}
        {!!job.error && !!job.completed && (
          <small>
            {tr("Already copied", "已复制")} · {job.completed}
          </small>
        )}
      </div>
      {job.running ? (
        <Button
          disabled={!job.id || canceling}
          onClick={() => {
            cancel(true);
            void post(peer, "transfer-cancel", { id: job.id }).catch(() =>
              cancel(false),
            );
          }}
        >
          {tr("Cancel", "取消")}
        </Button>
      ) : (
        <button
          className="rs-icon"
          aria-label={tr("Close", "关闭")}
          onClick={clear}
        >
          <X size={14} />
        </button>
      )}
    </section>
  );
}

export function ResearchTransfers({
  peers,
  local,
  children,
  reload,
}: {
  peers: Host[];
  local?: Row;
  children: React.ReactNode;
  reload: () => void;
}) {
  const drag = useRef<Selection | null>(null);
  const [choice, ask] = useState<Choice>();
  const [finished, finish] = useState<Copy>();
  const [active, show] = useState<{ request: Copy; id: string; local?: Row }[]>(
    [],
  );
  const available = !!peers.length;
  const bridge = useMemo<Bridge>(
    () => ({
      drag,
      finished,
      ask: (input) => {
        if (input.peer && !local?.available)
          bridge.start({
            ...input,
            peer: input.peer,
            direction: "download",
            target: "",
            picker: "destination",
          });
        else ask(input);
      },
      start: (request) =>
        show((old) => [...old, { request, id: crypto.randomUUID(), local }]),
    }),
    [local, finished],
  );
  useEffect(() => {
    drag.current = null;
    ask(undefined);
  }, [local?.folder_key, available]);
  return (
    <Context.Provider value={available ? bridge : null}>
      {children}
      {choice && available && (
        <Destination
          choice={choice}
          peers={peers}
          local={local}
          start={bridge.start}
          close={() => ask(undefined)}
        />
      )}
      {!!active.length && (
        <div className="ssh-copy-stack">
          {active.map((entry) => (
            <TransferStatus
              key={entry.id}
              request={entry.request}
              local={entry.local}
              finish={(operation) => {
                finish(operation);
                if (operation.direction === "download" && !operation.picker)
                  reload();
              }}
              clear={() => show((list) => list.filter((i) => i !== entry))}
            />
          ))}
        </div>
      )}
    </Context.Provider>
  );
}
