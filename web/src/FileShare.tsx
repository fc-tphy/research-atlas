import "./fileShare.css";
import React, { useEffect, useRef, useState } from "react";
import { api, Modal, token } from "./shared";
import { t, versionLabel } from "./locale";

type SavedFile =
  | { kind: "asset" | "build"; id: string }
  | { kind: "research"; id: string; path: string; folder_key: string }
  | { kind: "writing"; id: string; path: string; output?: boolean }
  | { kind: "exploration"; id: string; path: string }
  | { kind: "exploration"; id: string; source: string };

export type ShareTarget =
  | (SavedFile & { display?: string })
  | { kind: "work"; id: string; node?: string };
const eventName = "atlas:share-file";
export function shareFile(target: ShareTarget | ShareTarget[]) {
  window.dispatchEvent(
    new CustomEvent(eventName, {
      detail: Array.isArray(target) ? target : [target],
    }),
  );
}
export const shareLabel = (count: number) =>
  count > 1 ? t("分享 {n} 项…", { n: count }) : t("分享文件…");

export function shareActions(targets: (ShareTarget | undefined)[]) {
  if (!targets.length || targets.some((item) => !item)) return [];
  return [{ label: shareLabel(targets.length), run: () => shareFile(targets) }];
}

type Attachment = { id: string; filename: string; label?: string };
type Group = { title: string; choices: Attachment[]; preferred?: string };
type Entry = {
  title?: string;
  choices: (Attachment & { file: SavedFile; checked: boolean })[];
};
type Download = { name: string; type: string; source: SavedFile };
type Dialog =
  { entries: Entry[] } | { downloads: Download[]; prepared?: File[] };

function Attachments({
  entries,
  submit,
}: {
  entries: Entry[];
  submit: (files: SavedFile[]) => void;
}) {
  const [selected, setSelected] = useState(
    () =>
      new Set(
        entries.flatMap((entry) =>
          entry.choices.filter((a) => a.checked).map((a) => a.id),
        ),
      ),
  );
  const files = entries.flatMap((entry) =>
    entry.choices.filter((a) => selected.has(a.id)).map((a) => a.file),
  );
  return (
    <>
      <p>{t("选择要分享的附件")}</p>
      <div className="share-choices">
        {entries.map((entry, i) => (
          <section key={i}>
            {entry.title && <strong>{entry.title}</strong>}
            {!entry.choices.length && <small>{t("没有可分享的文件")}</small>}
            {entry.choices.map((a) => (
              <label key={a.id}>
                <input
                  type="checkbox"
                  checked={selected.has(a.id)}
                  onChange={(e) => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(a.id);
                    else next.delete(a.id);
                    setSelected(next);
                  }}
                />
                <span>
                  {a.filename}
                  {a.label && <small> · {versionLabel(a.label)}</small>}
                </span>
              </label>
            ))}
          </section>
        ))}
      </div>
      <div className="form-foot">
        <button
          className="btn primary"
          disabled={!files.length}
          onClick={() => submit(files)}
        >
          {shareLabel(files.length)}
        </button>
      </div>
    </>
  );
}

async function readFile({ source, name, type }: Download) {
  const response = await fetch("/api/v1/share-file?download=true", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Atlas-Token": token },
    body: JSON.stringify(source),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new Error(t(result.detail || "无法准备分享文件"));
  }
  return new File([await response.blob()], name, { type });
}

async function download(item: Download) {
  const file = await readFile(item);
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function downloadProjectFile(source: Extract<SavedFile, { path: string }>) {
  return download({
    source,
    name: source.path.split("/").pop()!,
    type: "application/octet-stream",
  });
}

export function FileShare({ onError }: { onError: (message: string) => void }) {
  const [dialog, show] = useState<Dialog>();
  const busy = useRef(false);
  const close = () => show(undefined);

  async function run(action: () => Promise<void>) {
    if (busy.current) return;
    busy.current = true;
    close();
    try {
      await action();
    } catch (e) {
      if (e.name !== "AbortError") onError(e.message || t("系统分享未能完成"));
    } finally {
      busy.current = false;
    }
  }

  async function browser(downloads: Download[], prepared?: File[]) {
    if (!navigator.share || !navigator.canShare) return show({ downloads });
    const files = prepared || [];
    if (!prepared) {
      for (const item of downloads) files.push(await readFile(item));
    }
    if (!navigator.canShare({ files })) return show({ downloads });
    // A delayed file read can outlast the original click's user activation.
    if (!prepared && navigator.userActivation?.isActive === false)
      return show({ downloads, prepared: files });
    try {
      await navigator.share({ files });
    } catch (e) {
      if (e.name === "NotAllowedError")
        return show(prepared ? { downloads } : { downloads, prepared: files });
      throw e;
    }
  }

  async function submit(files: SavedFile[]) {
    if (!files.length) throw new Error(t("没有可分享的文件"));
    const result = await api(
      "share-file",
      "POST",
      files.length === 1 ? files[0] : { items: files },
    );
    if (result.status === "browser") {
      const list = result.files || [{ ...result, index: 0 }];
      await browser(
        list.map(({ index, name, type }) => ({
          source: files[index],
          name,
          type,
        })),
      );
    }
  }

  async function open(targets: ShareTarget[]) {
    const works = targets.filter((s) => s.kind === "work");
    const groups: Group[] = works.length
      ? await api("share-file/attachments", "POST", { works })
      : [];
    let index = 0;
    const entries: Entry[] = targets.map((s, i) => {
      if (s.kind !== "work") {
        const { display, ...file } = s;
        const filename = "path" in file ? file.path : display || t("文件");
        return {
          choices: [{ id: "direct-" + i, filename, file, checked: true }],
        };
      }
      const group = groups[index++];
      return {
        title: group.title,
        choices: group.choices.map((a) => ({
          ...a,
          file: { kind: "asset", id: a.id },
          checked: group.choices.length === 1 || group.preferred === a.id,
        })),
      };
    });
    if (entries.every((entry) => !entry.choices.length))
      throw new Error(t("没有可分享的文件"));
    if (entries.some((entry) => entry.choices.length !== 1))
      return show({ entries });
    await submit(entries.map((entry) => entry.choices[0].file));
  }

  useEffect(() => {
    const receive = (event: CustomEvent<ShareTarget[]>) =>
      void run(() => open(event.detail));
    window.addEventListener(eventName, receive);
    return () => window.removeEventListener(eventName, receive);
  }, [onError]);

  if (!dialog) return null;
  return (
    <Modal title="分享文件…" close={close} className="file-share">
      {"entries" in dialog ? (
        <Attachments
          entries={dialog.entries}
          submit={(files) => void run(() => submit(files))}
        />
      ) : dialog.prepared ? (
        <>
          <div className="share-choices">
            {dialog.downloads.map((item, i) => (
              <div key={i}>{item.name}</div>
            ))}
          </div>
          <div className="form-foot">
            <button className="btn" onClick={close}>
              {t("取消")}
            </button>
            <button
              className="btn primary"
              onClick={() =>
                void run(() => browser(dialog.downloads, dialog.prepared))
              }
            >
              {shareLabel(dialog.prepared.length)}
            </button>
          </div>
        </>
      ) : (
        <>
          <p>
            {t("此设备暂时无法直接分享该文件。可以下载后在其他 App 中打开。")}
          </p>
          <div className="share-choices">
            {dialog.downloads.map((item, i) => (
              <label key={i}>
                <span>{item.name}</span>
                <button
                  className="btn"
                  onClick={() => {
                    void download(item).catch((e) => onError(e.message));
                    if (dialog.downloads.length === 1) close();
                  }}
                >
                  {t("下载文件")}
                </button>
              </label>
            ))}
          </div>
        </>
      )}
    </Modal>
  );
}
