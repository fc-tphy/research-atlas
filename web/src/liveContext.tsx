import React, {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { MonitorUp, ScreenShareOff } from "lucide-react";
import { draftKey, isRunSnapshot } from "./researchExplorerPaths";
import { type Layout, paperPrefix, folderPrefix } from "./researchLayout";
import { t } from "./locale";
import { api, Row } from "./shared";

// Keep live drafts separate from history, chat preferences and saved files.
const changes = new EventTarget();
let revision = 0;
function notify() {
  revision++;
  changes.dispatchEvent(new Event("change"));
}
function subscribe(listener: () => void) {
  changes.addEventListener("change", listener);
  return () => changes.removeEventListener("change", listener);
}
type Buffer = {
  workspace: string;
  owner: string;
  path: string;
  value: string;
  folder?: string;
};
let buffer: Buffer | undefined;
let shareDrafts = true;
let policyVersion = 0;
export function shareEditor(enabled: boolean) {
  policyVersion++;
  shareDrafts = enabled;
  notify();
}
export function useEditorBuffer(
  workspace: string,
  owner: string,
  path: string,
  value?: string,
  folder?: string,
) {
  useEffect(() => {
    if (value === undefined || !owner || !path) return;
    const entry = { workspace, owner, path, value, folder };
    buffer = entry;
    const id = window.setTimeout(notify, 300);
    return () => {
      clearTimeout(id);
      if (entry === buffer) {
        buffer = undefined;
        queueMicrotask(() => {
          if (!buffer) notify();
        });
      }
    };
  }, [workspace, owner, path, value, folder]);
}

function editorCode(entry: Buffer) {
  if (!entry.path.endsWith(".ipynb")) return entry.value;
  try {
    // Send cell sources in order, without embedded images, metadata or binary outputs.
    return JSON.parse(entry.value)
      .cells.map(
        (cell: Row, i: number) =>
          "# %% [" +
          cell.cell_type +
          " " +
          (i + 1) +
          "]\n" +
          (Array.isArray(cell.source)
            ? cell.source.join("")
            : cell.source || ""),
      )
      .join("\n\n");
  } catch {
    return entry.value;
  }
}
type Project = {
  pid: string;
  scope: Parameters<typeof draftKey>[0];
  layout: Layout;
  storageKey: string;
};
let project: Project | undefined;
type Pane = {
  path: string;
  text?: string;
  cell?: number;
  line?: number;
  column?: number;
};
const panes = new Map<string, Pane>();

export function useProjectSurface(
  pid: string,
  scope: Project["scope"],
  layout: Layout,
  storageKey: string,
) {
  useEffect(() => {
    const next = { pid, scope, layout, storageKey };
    project = next;
    notify();
    return () => {
      if (project === next) project = undefined;
    };
  }, [
    pid,
    scope.library,
    scope.prefix,
    scope.folderKey,
    scope.legacy,
    layout,
    storageKey,
  ]);
}

export function usePaneSurface(
  folder: string,
  path: string,
  text: string | undefined,
  cell: number | null,
  cursor: { line: number; column: number } | null,
) {
  useEffect(() => {
    const key = folder + "/" + path;
    const pane = { path, text, cell: cell ?? undefined, ...cursor };
    panes.set(key, pane);
    const timer = window.setTimeout(notify, 220);
    return () => {
      window.clearTimeout(timer);
      if (panes.get(key) === pane) panes.delete(key);
    };
  }, [folder, path, text, cell, cursor?.line, cursor?.column]);
}

export function useExplorerSurface(selection: string[], expanded: string[]) {
  useEffect(() => {
    notify();
  }, [selection, expanded]);
}

function researchScreen(work: Project, screen: Row) {
  const { layout, scope, storageKey } = work;
  const saved = (key: string) => {
    try {
      return JSON.parse(localStorage.getItem(key) || "null");
    } catch {
      return null;
    }
  };
  let active: string | undefined;
  const tabs = layout.tabs.map((tab) => {
    const path = tab.path;
    const pane = layout.panes.findIndex((row) => row.tab === tab.id);
    if (path.startsWith(folderPrefix))
      return { library_folder: path.slice(folderPrefix.length), pane };
    if (path.startsWith(paperPrefix))
      return { paper: path.slice(paperPrefix.length), pane };
    const surface = panes.get(scope.folderKey + "/" + path);
    let text;
    if (shareDrafts && !isRunSnapshot(path)) {
      const value = surface ? surface.text : saved(draftKey(scope, path))?.text;
      if (typeof value === "string") {
        text = editorCode({
          workspace: "research",
          owner: work.pid,
          path,
          value,
        });
        if (path === screen.file) {
          active = text;
          text = undefined;
        }
      }
    }
    return {
      path,
      pane,
      text,
      cell: surface?.cell,
      line: surface?.line,
      column: surface?.column,
    };
  });
  return {
    editor_folder: scope.folderKey,
    editor_text: active,
    project_state: {
      tabs,
      active_pane: layout.active,
      panel: layout.panel ? layout.panelTab : "",
      selected: saved(storageKey + ":explorer:selection"),
      expanded: saved(storageKey + ":explorer:expanded"),
    },
  };
}

const remoteSurfaces = new Map<string, {owner?:string, snapshot:()=>Row}>();
export function useRemoteSurface(owner:string|undefined,peer:Row,active:boolean,shared:boolean,layout:Layout,
  selected:string,selection:string,output:string|null,defaults:Row,storage:Pick<Storage,"getItem">,draft:(p:string)=>string,change:number) {
  useEffect(()=>{
    if(!shared || !peer.view_id) return;
    remoteSurfaces.set(peer.id,{owner,snapshot:()=>{
      const tabs=layout.tabs.map(tab=>{
        const path=tab.path;
        const pane=panes.get(peer.id+"/"+path);
        let text:string|undefined;
        if(shareDrafts) {
          const raw=storage.getItem(draft(path));
          if(raw)text=editorCode({workspace:"research",owner,path,value:JSON.parse(raw).text});
        }
        return {path,cell:pane?.cell,line:pane?.line,column:pane?.column,text};
      });
      return {view:peer.view_id,active,selected,selection:shareDrafts?selection:undefined,
        file:layout.tabs.find(t=>t.id===layout.panes[layout.active].tab)?.path, tabs,defaults,
        panel:output===null?"":output===""?"terminal":"output"};
    }});
    const timer=window.setTimeout(notify,200);
    return ()=>{
      window.clearTimeout(timer);
      remoteSurfaces.delete(peer.id);
      queueMicrotask(()=>{if(!remoteSurfaces.has(peer.id))notify()});
    };
  },[peer.view_id,owner,active,shared,layout,selected,selection,output,defaults,storage,change]);
}

export function editorScreen(workspace: string, screen: Row) {
  if (workspace==="research") {
    const servers=Array.from(remoteSurfaces.values()).filter(s=>(s.owner||"")===(screen.scope||"")).map(s=>s.snapshot());
    return {...(project && project.pid===screen.scope?researchScreen(project,screen):{}),
      ...(servers.length?{ssh_views:servers}:{})};
  }
  const entry = buffer;
  if (
    !shareDrafts ||
    !entry ||
    workspace !== entry.workspace ||
    screen.scope !== entry.owner ||
    screen.file !== entry.path
  )
    return {};
  return { editor_text: editorCode(entry), editor_folder: entry.folder };
}
export function useLiveEditor(workspace: string, screen: Row) {
  useEffect(() => {
    const previous = policyVersion;
    api("ai-permissions")
      .then((p) => {
        if (previous === policyVersion) shareEditor(p.share_editor);
      })
      .catch(() => {});
  }, [workspace]);
  const stamp = useSyncExternalStore(subscribe, () => revision);
  return useMemo(
    () => editorScreen(workspace, screen),
    [workspace, screen.scope, screen.file, stamp],
  );
}

type Share = {
  workspace: string;
  stream: MediaStream;
  video: HTMLVideoElement;
};
let share: Share | null = null;
export function stopSharing() {
  if (!share) return;
  const before = share;
  share = null;
  before.stream.getTracks().forEach((track) => track.stop());
  before.video.srcObject = null;
  notify();
}
export function useSharing(workspace: string) {
  return useSyncExternalStore(subscribe, () => share?.workspace === workspace);
}
export async function startSharing(workspace: string) {
  if (!navigator.mediaDevices?.getDisplayMedia)
    throw Error(t("请在支持屏幕共享的浏览器中打开 Atlas。"));
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 2 },
    audio: false,
  });
  stopSharing();
  const video = document.createElement("video");
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  const current = { workspace, stream, video };
  share = current;
  stream.getVideoTracks()[0].onended = () => {
    if (share === current) stopSharing();
  };
  try {
    await video.play();
  } catch (error) {
    if (current === share) stopSharing();
    throw error;
  }
  notify();
}
window.addEventListener("pagehide", stopSharing);
export function sharedFrame(workspace: string) {
  if (!share || share.workspace !== workspace) return undefined;
  const { video, stream } = share;
  if (!stream.active || !video.videoWidth || video.readyState < 2)
    throw Error(t("屏幕共享已中断，请停止共享或重新选择画面。"));
  const canvas = document.createElement("canvas");
  for (let size = 2048; size >= 512; size /= 2) {
    const factor = Math.min(
      1,
      size / Math.max(video.videoWidth, video.videoHeight),
    );
    canvas.width = Math.round(video.videoWidth * factor);
    canvas.height = Math.round(video.videoHeight * factor);
    canvas
      .getContext("2d")!
      .drawImage(video, 0, 0, canvas.width, canvas.height);
    const png = canvas.toDataURL("image/png");
    if (png.length < 12000000) return png;
  }
  throw Error(t("共享画面无效"));
}

const sources = ["share_editor", "share_terminal", "share_variables"];

export function LiveSettings({
  policy,
  update,
  workspace,
}: {
  policy: Row;
  update: (changes: Record<string, boolean>) => void;
  workspace: string;
}) {
  const sharing = useSharing(workspace);
  const [error, setError] = useState("");
  const restricted = sources.some((key) => policy[key] === false);
  return (
    <section className="permission-live">
      <h3>{t("对话上下文")}</h3>
      <p className="permission-note">
        {t(
          workspace === "research"
            ? "工作状态跟随文件权限。AI 可查看已授权的文件、草稿、终端、内核变量和运行结果。"
            : "AI 按当前工作区的权限自动读取可用内容。",
        )}
      </p>
      {restricted && (
        <button
          type="button"
          className="permission-share"
          onClick={() =>
            update(Object.fromEntries(sources.map((key) => [key, true])))
          }
        >
          {t("恢复此前关闭的上下文权限")}
        </button>
      )}
      <div>
        <button
          type="button"
          className="permission-share"
          onClick={async () => {
            setError("");
            if (sharing) {
              stopSharing();
              return;
            }
            try {
              await startSharing(workspace);
            } catch (e) {
              if (e.name !== "NotAllowedError" && e.name !== "AbortError")
                setError(e.message);
            }
          }}
        >
          {sharing ? <ScreenShareOff size={14} /> : <MonitorUp size={14} />}
          {t(sharing ? "停止共享" : "共享屏幕或窗口")}
        </button>
        <p className="permission-note">
          {t(
            "共享期间，每次发送消息都会把所选画面的截图发给当前模型，可能包含其他应用的信息。",
          )}
        </p>
      </div>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
