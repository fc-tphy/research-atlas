import React, { useState } from "react";
import { X } from "lucide-react";
import { t } from "./locale";
import { atButton, Nearby, NearbyTitle } from "./Nearby";
import { useDesk } from "./workspaceUI";
import "./project-catalog.css";

export type RenameTitle = (anchor: ReturnType<typeof atButton>) => void;
type NameEdit = {
  anchor: ReturnType<typeof atButton>;
  label: string;
  value?: string;
  parent?: string;
  path?: string;
  save: (name: string) => Promise<unknown>;
};

export function useNameEditor() {
  const desk = useDesk();
  const [edit, editTitle] = useState<NameEdit | null>(null);
  function renameActions(rename: RenameTitle) {
    return {
      onContextMenu(e: React.MouseEvent<HTMLElement>) {
        e.preventDefault();
        e.stopPropagation();
        const origin = e.currentTarget;
        const anchor = atButton(origin, e.clientX || e.clientY ? e : undefined);
        desk.setMenu({
          origin,
          x: anchor.rect.left,
          y: anchor.rect.bottom,
          actions: [{ label: t("重命名"), run: () => rename(anchor) }],
        });
      },
      onKeyDown(e: React.KeyboardEvent<HTMLElement>) {
        if (e.key !== "F2") return;
        e.preventDefault();
        e.stopPropagation();
        rename(atButton(e.currentTarget));
      },
    };
  }
  const titlePopup = edit && (
    <NameEditor
      key={edit.label + edit.value}
      edit={edit}
      close={() => editTitle(null)}
    />
  );
  return { editTitle, titlePopup, renameActions };
}

function NameEditor({ edit, close }: { edit: NameEdit; close: () => void }) {
  const [value, change] = useState(edit.value || "");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const changed = value.trim() && value.trim() !== edit.value;
  return (
    <Nearby floating
      label={edit.label}
      anchor={edit.anchor}
      close={close}
      className="pc-fly name-editor"
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (!changed || busy) return;
          wait(true);
          fail("");
          try {
            await edit.save(value.trim());
            close();
          } catch (e) {
            fail(e.message);
          } finally {
            wait(false);
          }
        }}
      >
        <NearbyTitle><strong>{edit.label}</strong></NearbyTitle>
        <input
          data-initial-focus
          aria-label={edit.label}
          value={value}
          maxLength={edit.parent ? undefined : 200}
          disabled={busy}
          onChange={(e) => change(e.target.value)}
          onFocus={(e) => e.target.select()}
        />
        {edit.parent && (
          <small className="wa-location">
            {edit.parent.replace(/\/$/, "") + "/" + value.trim()}
          </small>
        )}
        {edit.path && (
          <small title={edit.path}>{t("本地文件夹保持不变")}</small>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" onClick={close}>
            {t("取消")}
          </button>
          <button className="wa-primary" disabled={busy || !changed}>
            {edit.parent ? t("创建") : t("保存")}
          </button>
        </footer>
      </form>
    </Nearby>
  );
}
