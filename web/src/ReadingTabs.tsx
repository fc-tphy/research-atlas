import React from "react";
import { FolderNameHint } from "./FolderNameHint";
import { useDesk } from "./workspaceUI";

export function ReadingTabs({
  focus,
  assistant,
  manager,
  stripRef,
  onContextMenu,
  onDragLeaveGroup,
  children,
}: {
  focus: boolean;
  manager: React.ReactNode;
  stripRef: React.Ref<HTMLDivElement>;
  onContextMenu: React.MouseEventHandler;
  onDragLeaveGroup: () => void;
  assistant: React.ReactNode;
  children: React.ReactNode;
}) {
  const desk = useDesk();
  return (
    <div className="reading-tabs-host"
      onDragOverCapture={(e) => {
        if (!(e.target as Element).closest("[data-group]")) onDragLeaveGroup();
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node))
          onDragLeaveGroup();
      }}
    >
      <div className="reading-tabs-bar" onContextMenu={onContextMenu}>
        <div className="tab-strip" ref={stripRef}>
          {children}
          <FolderNameHint />
        </div>
        <div className="reading-tabs-actions">
          {manager}
          {focus && assistant}
          {desk.focusActions}
        </div>
      </div>
    </div>
  );
}
