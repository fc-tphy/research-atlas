import React, { useRef, useState } from "react";
import { FileText, Paperclip, FolderOpen, Pencil, Trash2 } from "lucide-react";
import { api, asBase64, Button, ErrorLine, fileSize, type Row } from "./shared";
import { t as tr, versionLabel } from "./locale";
import { useDesk } from "./workspaceUI";
import { shareActions } from "./FileShare";
import { visitDroppedFiles } from "./researchExplorerPaths";
import "./literature.css";

type Candidate = { file: File; path: string };

export function AttachmentList({ work, files, version, open, changed, added, title, choose = false }: {
  work: string; files: Row[]; version: string; open: (file: Row) => void;
  changed: () => Promise<void>; added?: (asset: string) => void;
  title?: string; choose?: boolean;
}) {
  const desk = useDesk();
  const [edit, setEdit] = useState<{ id: string; action: "rename" | "remove" }>();
  const [name, setName] = useState("");
  const [pending, setPending] = useState<"manage" | "add" | null>(null);
  const busy = pending !== null;
  const [error, setError] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [checked, setChecked] = useState(new Set<File>());
  const choosing = candidates.length > 0;
  const canAdd = !busy && !edit && !choosing;
  const path = "works/" + work + "/attachments";
  async function apply(operation: () => Promise<void>) {
    if (busy) return;
    setPending("manage");
    setError("");
    try {
      await operation();
      setEdit(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(null);
    }
  }
  function begin(file: Row, action: "rename" | "remove") {
    setName(file.filename);
    setError("");
    setEdit({ id: file.id, action });
  }
  function reveal(file: Row) {
    return apply(async () => {
      const result = await api("literature/assets/" + file.id + "/reveal", "POST", {});
      if (!result.selected) throw new Error(tr("无法在文件夹中显示附件"));
    });
  }
  function showMenu(e: React.MouseEvent<HTMLLIElement> | React.KeyboardEvent<HTMLLIElement>, file: Row) {
    if (!canAdd) return;
    e.preventDefault();
    e.stopPropagation();
    const origin = e.currentTarget.querySelector<HTMLButtonElement>(".attachment-open")!;
    const box = origin.getBoundingClientRect();
    desk.setMenu({
      origin,
      x: "clientX" in e ? e.clientX : box.left,
      y: "clientY" in e ? e.clientY : box.bottom,
      actions: [
        ...(file.readable ? [
          { label: tr(choose ? "选择附件" : "打开"), run: () => open(file) },
          { label: tr("在文件夹中显示"), run: () => reveal(file) },
          ...(/\.pdf$/i.test(file.filename) ? [{
            label: tr("将 PDF 另存为…"),
            run: () => apply(async () => { await api("literature/assets/" + file.id + "/save-pdf", "POST"); }),
          }] : []),
          ...shareActions([{ kind: "asset", id: file.id }]),
        ] : []),
        { label: tr("复制文件名"), divider: !!file.readable,
          run: () => apply(() => navigator.clipboard.writeText(file.filename)) },
        { label: tr("重命名附件"), run: () => begin(file, "rename") },
        { label: tr("移除附件"), divider: true, run: () => begin(file, "remove") },
      ],
    });
  }
  async function add(rows: File[]) {
    setPending("add");
    let id = "";
    const failures: string[] = [];
    for (const file of rows) {
      try {
        const payload = { action: "add", version, filename: file.name, base64: await asBase64(file) };
        id = (await api("literature/" + path, "POST", payload)).asset;
      } catch (err) {
        failures.push(file.name + " · " + (err as Error).message);
      }
    }
    if (id) await changed();
    if (failures.length) throw new Error(failures.join("\n"));
    if (rows.length === 1 && id) added?.(id);
  }
  function chooseFolder(items: Candidate[]) {
    const visible = items.filter(item => !item.path.split("/").some(part => part.startsWith(".")));
    setError(visible.length ? "" : tr("此文件夹中没有可添加的文件"));
    setChecked(new Set());
    setCandidates(visible.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })));
  }
  function over(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = canAdd ? "copy" : "none";
    setDragging(canAdd);
  }
  function drop(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (!canAdd) return;
    void apply(async () => {
      const items: Candidate[] = [];
      let hasFolder = false;
      await visitDroppedFiles(e.dataTransfer, (file, path) => {
        items.push({ file, path });
      }, path => {
        hasFolder = true;
        return !path.split("/").pop()?.startsWith(".");
      });
      if (hasFolder) chooseFolder(items);
      else if (items.length) await add(items.map(item => item.file));
      else throw new Error(tr("读取附件失败"));
    });
  }
  return <div className={"attachment-manager" + (dragging ? " dragging" : "")}
    onDragEnter={over} onDragOver={over} onDrop={drop}
    onDragLeave={e => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
    }}>
    {title && <div className="attachment-work" title={title}>{title}</div>}
    <ul className="original-file-list">
      {files.map(file => {
        const active = edit?.id === file.id;
        const renaming = active && edit.action === "rename";
        const label = versionLabel(file.label);
        const status = !file.readable ? tr("原件缺失") : file.state === "failed" ? tr("解析失败") : "";
        return <li key={file.id} onContextMenu={e => showMenu(e, file)}
          onKeyDown={e => {
            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) showMenu(e, file);
          }}>
          {renaming ? <input autoFocus value={name} aria-label={tr("重命名附件")}
            onFocus={e => e.target.setSelectionRange(0, name.lastIndexOf(".") > 0 ? name.lastIndexOf(".") : name.length)}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Escape" && !e.nativeEvent.isComposing) { e.stopPropagation(); setEdit(undefined); setError(""); }
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.closest("li")?.querySelector<HTMLButtonElement>(".attachment-confirm")?.click();
              }
            }} /> : <button type="button" className="attachment-open" disabled={!canAdd}
              title={file.filename} onClick={() => open(file)}>
              <FileText size={16} />
              <span>{file.filename}<small>{fileSize(file.size)}
                {label && label !== "Unspecified version" && " · " + label}
                {status && <strong> · {status}</strong>}</small></span>
            </button>}
          {!active && <>
            {file.readable && <button type="button" className="desk-icon" disabled={!canAdd}
              title={tr("在文件夹中显示") + "\n" + file.rel}
              aria-label={tr("在文件夹中显示") + " · " + file.filename}
              onClick={() => reveal(file)}>
              <FolderOpen size={14} />
            </button>}
            <button className="desk-icon" type="button" disabled={!canAdd} title={tr("重命名附件")}
              aria-label={tr("重命名附件") + " · " + file.filename}
              onClick={() => begin(file, "rename")}>
              <Pencil size={14} />
            </button>
            <button className="desk-icon" type="button" disabled={!canAdd} title={tr("移除附件")}
              aria-label={tr("移除附件") + " · " + file.filename}
              onClick={() => begin(file, "remove")}>
              <Trash2 size={14} />
            </button>
          </>}
          {active && <>
            {!renaming && <small>{tr("仅从此条目移除，保留原文件和笔记。")}</small>}
            <Button className="attachment-confirm" disabled={busy || (renaming && !name.trim())}
              onClick={() => apply(async () => {
                await api("literature/" + path, "POST", { action: edit.action, asset: file.id, filename: name.trim() });
                await changed();
              })}>{tr(renaming ? "保存" : "确认移除")}</Button>
            <Button disabled={busy} onClick={() => { setEdit(undefined); setError(""); }}>{tr("取消")}</Button>
          </>}
        </li>;
      })}
    </ul>
    <ErrorLine text={error} />
    <input ref={picker} hidden type="file" multiple aria-label={tr("附加本地文件")}
      onChange={e => {
        const files = Array.from(e.currentTarget.files || []);
        e.currentTarget.value = "";
        if (files.length) void apply(() => add(files));
      }} />
    <input ref={folder} hidden type="file" multiple {...{ webkitdirectory: "" }}
      aria-label={tr("选择文件夹…")} onChange={e => {
        const files = Array.from(e.currentTarget.files || []);
        e.currentTarget.value = "";
        chooseFolder(files.map(file => ({ file, path: file.webkitRelativePath || file.name })));
      }} />
    {choosing ? <div className="attachment-chooser">
      <div className="attachment-actions">
        <label><input type="checkbox" checked={checked.size === candidates.length}
          ref={el => { if (el) el.indeterminate = !!checked.size && checked.size < candidates.length; }}
          onChange={e => setChecked(new Set(e.target.checked ? candidates.map(i => i.file) : []))} />
          {tr("选择全部文件")} · {checked.size}/{candidates.length}
        </label>
      </div>
      <div className="attachment-candidates" role="group" aria-label={tr("请选择要添加的文件")}>
        {candidates.map(({ file, path }, index) => <label key={index} title={path}>
          <input type="checkbox" checked={checked.has(file)} onChange={() => {
            const next = new Set(checked);
            if (next.has(file)) next.delete(file);
            else next.add(file);
            setChecked(next);
          }} />
          <span>{path}</span>
        </label>)}
      </div>
      <div className="attachment-actions">
        <Button onClick={() => { setCandidates([]); setChecked(new Set()); }}>{tr("取消")}</Button>
        <Button className="primary" disabled={!checked.size || busy} onClick={() => {
          const files = candidates.filter(i => checked.has(i.file)).map(i => i.file);
          setCandidates([]);
          setChecked(new Set());
          void apply(() => add(files));
        }}>{tr("添加所选文件")}</Button>
      </div>
    </div> : !edit && <div className="attachment-drop">
      <span role="status">{tr(pending === "add" ? "正在添加附件…" : "拖放文件或文件夹到这里")}</span>
      <div className="attachment-actions">
        <Button disabled={busy} onClick={() => picker.current?.click()}>
          <Paperclip size={14} />{tr("选择文件")}
        </Button>
        <Button disabled={busy} onClick={() => folder.current?.click()}>
          <FolderOpen size={14} />{tr("选择文件夹…")}
        </Button>
      </div>
    </div>}
  </div>;
}

