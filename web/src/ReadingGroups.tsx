import { canStartDrag } from "./primaryDrag";
import { useFloatingWindow } from "./FloatingWindow";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  MoveDiagonal2,
  Plus,
  Trash2,
  X,
  Ungroup,
  RotateCcw,
  PanelTopClose,
} from "lucide-react";
import { groupColors, nextColor } from "./tabStrip";
import { t } from "./locale";
import { remember, stored, useDesk } from "./workspaceUI";
import { Button, type Row } from "./shared";
import "./tab-groups.css";

export type GroupAnchor = {
  button: HTMLElement;
  dx: number;
  dy: number;
  group?: string;
};
type Props = {
  anchor: GroupAnchor;
  groups: Row[];
  tabs: Row[];
  close: () => void;
  submit: (payload: Row) => Promise<Row>;
  act: (run: () => Promise<void>) => void;
};

function GroupEditor({
  group,
  tabs,
  run,
  expanded,
}: {
  group: Row;
  tabs: Row[];
  run: (payload: Row) => void;
  expanded: boolean;
}) {
  const [name, setName] = useState(group.title as string);
  const [confirm, setConfirm] = useState(false);
  const [open, setOpen] = useState(expanded);
  const members = tabs.filter((tab) => tab.group_id === group.id);
  const available = tabs.filter((tab) => tab.group_id !== group.id);
  const count = group.closed ? group.saved?.length || 0 : members.length;
  const command = (op: string, extra: Row = {}) =>
    run({ op, group: group.id, ...extra });
  function save() {
    if (name.trim() !== group.title)
      command("group_edit", { title: name.trim() });
  }
  const fields = open && (
    <div className="reading-group-editor">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <input
          aria-label={t("编辑组名")}
          placeholder={t("组名可留空")}
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
          onBlur={(e) => {
            if (e.relatedTarget !== e.target.form?.querySelector("button"))
              save();
          }}
        />
        <Button type="submit" disabled={name.trim() === group.title}>
          {t("重命名")}
        </Button>
      </form>
      <div className="group-colors" role="group" aria-label={t("组颜色")}>
        {Object.entries(groupColors).map(([color, label]) => (
          <button
            key={color}
            type="button"
            data-group-color={color}
            aria-label={t(label)}
            title={t(label)}
            aria-pressed={color === group.color}
            onClick={() => command("group_edit", { color })}
          >
            {color === group.color && <Check size={13} strokeWidth={3} />}
          </button>
        ))}
      </div>
      {group.closed ? (
        <button
          className="group-action"
          onClick={() => command("group_restore")}
        >
          <RotateCcw size={14} />
          {t("重新打开标签组")}
        </button>
      ) : (
        <>
          {!!available.length && (
            <select
              aria-label={t("添加标签到组")}
              value=""
              onChange={(e) => {
                if (e.target.value)
                  command("group_tab", { tab: e.target.value });
              }}
            >
              <option value="">{t("添加标签到组")}</option>
              {available.map((tab) => (
                <option key={tab.id} value={tab.id}>
                  {tab.title}
                </option>
              ))}
            </select>
          )}
          {!!members.length && (
            <ul>
              {members.map((tab) => (
                <li key={tab.id}>
                  <button
                    type="button"
                    className="group-member"
                    title={tab.title}
                    onClick={() => run({ op: "focus", tab: tab.id })}
                  >
                    {tab.title}
                  </button>
                  <button
                    type="button"
                    title={t("将 {title} 移出组", { title: tab.title })}
                    onClick={() =>
                      run({ op: "group_tab", group: null, tab: tab.id })
                    }
                  >
                    <X size={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <button
            className="group-action"
            title={t("解散分组并保留打开的标签")}
            onClick={() => command("group_delete")}
          >
            <Ungroup size={14} />
            {t("解散组")}
          </button>
          <button
            className="group-action"
            title={t("以后可从标签组管理中重新打开")}
            onClick={() => command("group_close")}
          >
            <PanelTopClose size={14} />
            {t("关闭标签组")}
          </button>
        </>
      )}
      {confirm ? (
        <div className="group-confirm">
          <span>
            {t(
              group.closed
                ? "删除此标签组？原始文件会保留。"
                : "关闭这组标签并删除分组？原始文件会保留。",
            )}
          </span>
          <button onClick={() => setConfirm(false)}>{t("取消")}</button>
          <button
            className="group-danger"
            onClick={() => command("group_forget")}
          >
            {t("删除")}
          </button>
        </div>
      ) : (
        <button
          className="group-action group-danger"
          onClick={() => setConfirm(true)}
        >
          <Trash2 size={14} />
          {t("删除标签组")}
        </button>
      )}
    </div>
  );
  if (expanded)
    return <div className="reading-group single-group">{fields}</div>;
  return (
    <details
      className="reading-group"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setConfirm(false);
      }}
    >
      <summary>
        <ChevronRight size={13} aria-hidden="true" />
        <i data-group-color={group.color} aria-hidden="true" />
        <span title={group.title}>{group.title || t("未命名组")}</span>
        <small>{count}</small>
      </summary>
      {fields}
    </details>
  );
}

export function ReadingGroups({
  anchor,
  groups,
  tabs,
  close,
  submit,
  act,
}: Props) {
  const label = anchor.group ? "标签组" : "管理标签组";
  const key =
    useDesk().key +
    (anchor.group ? ":group-editor-size" : ":group-manager-size");
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = panel.current!;
    function position() {
      if (node.hidden || node.dataset.moved) return;
      const rect = anchor.button.getBoundingClientRect();
      const x = rect.left + Math.min(rect.width, anchor.dx);
      const y = rect.top + Math.min(rect.height, anchor.dy);
      const below = y + 5;
      const top =
        below + node.offsetHeight + 8 <= innerHeight
          ? below
          : Math.max(
              8,
              Math.min(
                y - node.offsetHeight - 5,
                innerHeight - node.offsetHeight - 8,
              ),
            );
      node.style.top = top + "px";
      node.style.left =
        Math.max(8, Math.min(x, innerWidth - node.offsetWidth - 8)) + "px";
    }
    position();
    node
      .querySelector<HTMLInputElement>("input")
      ?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(node);
    observer.observe(anchor.button);
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [anchor]);
  function dismiss() {
    anchor.button.focus({ preventScroll: true });
    close();
  }
  const floating = useFloatingWindow(panel, t(label), dismiss);
  useEffect(() => {
    if (anchor.group && !groups.some((g) => g.id === anchor.group)) close();
  }, [groups, anchor.group, close]);
  const [size, setSize] = useState(() =>
    stored<{ width?: number; height?: number }>(key, {}),
  );
  function fit(width: number, height: number) {
    return {
      width: Math.min(window.innerWidth - 16, Math.max(240, Math.round(width))),
      height: Math.min(
        window.innerHeight - 16,
        Math.max(108, Math.round(height)),
      ),
    };
  }
  function saveSize(next: typeof size) {
    remember(key, next);
    setSize(next);
  }
  function resize(e: React.PointerEvent<HTMLButtonElement>) {
    if (!canStartDrag(e)) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const dialog = handle.closest<HTMLElement>("[role=dialog]")!;
    const initial = dialog.getBoundingClientRect();
    const startX = e.clientX,
      startY = e.clientY;
    const oldStyle = { width: dialog.style.width, height: dialog.style.height };
    handle.setPointerCapture(e.pointerId);
    function move(event: PointerEvent) {
      const next = fit(
        initial.width + event.clientX - startX,
        initial.height + event.clientY - startY,
      );
      dialog.style.width = next.width + "px";
      dialog.style.height = next.height + "px";
    }
    function finish(event: PointerEvent) {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", finish);
      handle.removeEventListener("lostpointercapture", finish);
      if (event.type === "pointerup") {
        move(event);
        const final = dialog.getBoundingClientRect();
        saveSize(fit(final.width, final.height));
      } else Object.assign(dialog.style, oldStyle);
    }
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", finish);
    handle.addEventListener("lostpointercapture", finish);
  }
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const run = (payload: Row) =>
    act(async () => {
      await submit(payload);
      if (
        payload.op === "focus" ||
        (anchor.group &&
          ["group_close", "group_forget", "group_delete"].includes(payload.op))
      )
        close();
    });
  const currentGroup = groups.find((g) => g.id === anchor.group);
  return createPortal(
    <section
      {...floating.frame}
      id="reading-group-popover"
      role="dialog"
      aria-label={t(label)}
      className="reading-groups-popover"
      data-sized={!!size.height || undefined}
      style={size}
    >
      <header {...floating.handle}>
        {currentGroup && (
          <i data-group-color={currentGroup.color} aria-hidden="true" />
        )}
        <strong>{currentGroup?.title || t(label)}</strong>
        {floating.button}
        <button type="button" aria-label={t("关闭")} onClick={dismiss}>
          <X size={13} />
        </button>
      </header>
      <div className="reading-groups">
        {!anchor.group && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (creating) return;
              setCreating(true);
              act(async () => {
                try {
                  await submit({
                    op: "new_group",
                    title: title.trim(),
                    color: nextColor(groups),
                    tabs: [],
                  });
                  setTitle("");
                } finally {
                  setCreating(false);
                }
              });
            }}
          >
            <input
              aria-label={t("组名")}
              placeholder={t("组名可留空")}
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <Button type="submit" primary disabled={creating}>
              <Plus size={15} />
              {t("创建组")}
            </Button>
          </form>
        )}
        {groups
          .filter((g) => (anchor.group ? g.id === anchor.group : !g.closed))
          .map((group) => (
            <GroupEditor
              key={group.id}
              group={group}
              tabs={tabs}
              run={run}
              expanded={!!anchor.group}
            />
          ))}
        {!anchor.group && groups.some((g) => g.closed) && (
          <>
            <div className="group-section">{t("关闭的标签组")}</div>
            {groups
              .filter((g) => g.closed)
              .map((group) => (
                <GroupEditor
                  key={group.id}
                  group={group}
                  tabs={tabs}
                  run={run}
                  expanded={false}
                />
              ))}
          </>
        )}
      </div>
      <button
        type="button"
        className="group-size-grip"
        title={t("调整标签组窗口大小")}
        aria-label={t("调整标签组窗口大小")}
        onPointerDown={resize}
        onKeyDown={(e) => {
          const delta = {
            ArrowLeft: [-24, 0],
            ArrowRight: [24, 0],
            ArrowUp: [0, -24],
            ArrowDown: [0, 24],
          }[e.key];
          if (!delta) return;
          e.preventDefault();
          const rect = e.currentTarget
            .closest("[role=dialog]")!
            .getBoundingClientRect();
          saveSize(fit(rect.width + delta[0], rect.height + delta[1]));
        }}
      >
        <MoveDiagonal2 size={14} />
      </button>
    </section>,
    document.body,
  );
}
