import { api, type Row } from "./shared";
import { readLayout, type Layout } from "./researchLayout";
import { readProjectFile, projectFileRoute, warmPdfDecoder } from "./useTabRead";

// Only the binding identity survives a desk change. Both the file and media
// endpoints validate it before accessing the disk. No open document is cached.
let previousFolder: { library: string; project: string; key: string; pdf: boolean } | undefined;
export function rememberResearchFolder(library: string, project: string, key: string, pdf: boolean) {
  previousFolder = { library, project, key, pdf };
}
export function warmResearchReader(library?: string) {
  if (previousFolder?.pdf && previousFolder.library === library) warmPdfDecoder();
}

function visiblePaths(layout: Layout) {
  const visible = new Set(layout.panes.map((pane) => pane.tab));
  return layout.tabs.filter((tab) => visible.has(tab.id)).map((tab) => tab.path);
}

// The destination is known before the compositor captures the old view. Let
// the same requests the desk would make overlap that capture. A ticket belongs
// to one navigation and each response has one consumer, including on failure.
export function workspaceArrival(page: string, object: Row | null, reader: Row | null, library?: string) {
  type Ticket = { request: Promise<Row>; value?: Row };
  const requests = new Map<string, Ticket>();
  let opening: Promise<unknown> | undefined;
  function start(path: string, method = "GET", ready?: (data: Row) => void | Promise<unknown>, load?: () => Promise<Row>) {
    const ticket: Ticket = { request: load ? load() : api(path, method) };
    requests.set(method + " " + path, ticket);
    // A result that arrived during the compositor capture can initialize the
    // first render. The layout effect still consumes the single-use ticket.
    return ticket.request.then(data => {
      ticket.value = data;
      return ready?.(data);
    }).catch(() => {});
  }
  // Secondary reads belong to this arrival. Drop any untaken result
  // once the destination has mounted its panes.
  const prepared = new Set<string>();
  function prepare(path: string, load?: () => Promise<Row>) {
    if (requests.has("GET " + path)) return;
    prepared.add("GET " + path);
    return start(path, "GET", undefined, load);
  }
  function dropUnused(waiting: string[] = []) {
    const retain = new Set(waiting.map((path) => "GET " + path));
    for (const key of prepared) {
      if (retain.has(key)) continue;
      requests.delete(key);
      prepared.delete(key);
    }
  }
  if (page === "literature" && reader && (!object || object.kind === "work")) {
    start("literature/views?fallback=true&view=" + encodeURIComponent(reader.layout.view ?? "framework"));
    // Start only the focused PDF, never hidden tabs or the catalog. The
    // reader shares this task as soon as the workspace transition commits.
    const { layout } = reader;
    if (layout.screen === "reader" && layout.activePane) {
      const tab = reader.tabs.find((item: Row) => item.id === layout[layout.activePane]);
      if (tab?.asset && /\.pdf$/i.test(tab.filename)) {
        const pos = tab.pane_positions?.[layout.activePane] ?? tab.position;
        void import("./ArticleReader").then(({ prepareLibraryPdf }) =>
          prepareLibraryPdf(tab.asset, pos?.page || 0, tab.size),
        ).catch(() => {});
      }
    }
  } else if (page === "research" && (!object || object.kind === "project")) {
    if (object) {
      const prefix = "research-space/" + object.id;
      const key = "atlas-research:" + library + ":" + object.id;
      function stage(folder: string, legacy = false) {
        const layout = readLayout(key + ":" + folder, legacy ? key : undefined);
        const active = layout.tabs.find(tab => tab.id === layout.panes[layout.active]?.tab)?.path;
        let staged: Promise<void> | undefined;
        const load = (path: string) => prepare(projectFileRoute(prefix, path, folder),
          path === active ? () => readProjectFile(prefix, path, folder, undefined,
            started => { staged = started; }) : undefined);
        const foreground = active && !active.startsWith(":") ? load(active) : undefined;
        for (const path of visiblePaths(layout))
          if (path !== active && !path.startsWith(":")) load(path);
        // Start operators before React lays out the desk. Only the single
        // small foreground PDF qualifies. The file ticket remains usable
        // independently if showWorkspace releases the snapshot sooner.
        return foreground?.then(() => staged);
      }
      let known: string | undefined;
      try {
        if (previousFolder?.library === library && previousFolder?.project === object.id &&
            !sessionStorage.getItem("atlas-ssh:" + library)) known = previousFolder.key;
      } catch { /* Storage unavailable. The mounted workspace can read normally. */ }
      const foreground = known ? stage(known) : undefined;
      const index = start("research-space");
      const project = start(prefix, "GET", (data) => {
        if (!library || !data.bound || !data.available || data.project.id !== object.id) return;
        if (sessionStorage.getItem("atlas-ssh:" + library)) return;
        return data.folder_key === known ? foreground : stage(data.folder_key, data.legacy_layout);
      });
      // Do not wait for unrelated panes, the assistant or a PDF raster.
      opening = Promise.all([index, project]);
    } else start("research-space");
  } else if (page === "writing" && object?.kind === "manuscript") {
    start("writing/" + object.id + "?since=");
  } else if (page === "learning" && object?.kind === "course") {
    start("exploration/projects", "PUT");
    // Only re-index an existing project. Legacy courses may need conversion
    // on open, so leave their first open to the mounted workspace.
    if (object.data?.exploration) {
      const prefix = "exploration/" + object.id;
      start(prefix + "/open", "PUT", (view) => {
        if (!library || view.id !== object.id) return;
        const layout = readLayout("ex:" + library + ":" + object.id + ":panes");
        for (const id of visiblePaths(layout))
          if (view.notes.some((note: Row) => note.id === id)) prepare(prefix + "/notes/" + id);
      });
    }
  }
  if (["literature", "research", "writing", "learning"].includes(page)) {
    // Reading a draft early is safe. Creating or selecting a conversation
    // stays in the mounted assistant, after navigation has succeeded.
    start("chat/" + page + "/active-conversation");
  }
  function read(path: string, method = "GET") {
    const key = method + " " + path;
    const result = requests.get(key);
    if (!result) return api(path, method);
    prepared.delete(key);
    requests.delete(key);
    return result.request;
  }
  const peek = (path: string) => requests.get("GET " + path)?.value;
  const consume = (path: string) => {
    prepared.delete("GET " + path);
    requests.delete("GET " + path);
  };
  return Object.assign(read, { dropUnused, peek, consume, opening });
}
