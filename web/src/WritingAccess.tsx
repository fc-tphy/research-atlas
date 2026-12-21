import React, { useState } from "react";
import { tr } from "./writingUtils";
import type { Row } from "./shared";

export function WritingAccess({
  state,
  change,
}: {
  state: Row;
  change: (scope: string) => Promise<any>;
}) {
  const [saving, save] = useState(false);
  const [error, fail] = useState("");
  const scope =
    state.ai_scope !== "full" ? "local" : state.ai_read_only ? "read" : "full";
  const modes = [
    [
      "local",
      tr("No access", "禁止访问"),
      tr(
        "Block manuscript access for both writing and linked research assistants.",
        "写作及关联课题中的 AI 都无法访问此稿件。",
      ),
    ],
    [
      "read",
      tr("Read only", "只读"),
      tr(
        "AI can read the manuscript and suggest edits. You apply the changes.",
        "AI 可以阅读稿件并提出修改建议，由你决定是否采纳。",
      ),
    ],
    [
      "full",
      tr("Read and write", "读写"),
      tr(
        "With workspace write access, AI can edit files, organize folders and insert citations.",
        "对话权限为「工作区读写」时，AI 可编辑文件、整理目录和插入引用。",
      ),
    ],
  ];
  return (
    <>
      <label className="permission-row">
        <span>{tr("Manuscript access", "稿件权限")}</span>
        <select
          disabled={saving}
          value={scope}
          title={state.title}
          onChange={async (e) => {
            save(true);
            fail("");
            try {
              const result = await change(e.target.value);
              if (!result)
                fail(
                  tr(
                    "Could not update manuscript access.",
                    "未能更新稿件权限。",
                  ),
                );
            } catch (e) {
              fail(e.message);
            } finally {
              save(false);
            }
          }}
        >
          {modes.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="permission-note">
        {modes.find((m) => m[0] === scope)[2]}{" "}
        {tr(
          "Linked research files are read-only and follow their project permissions. Papers follow library permissions.",
          "关联课题文件按课题权限只读访问，文献权限沿用馆藏设置。",
        )}
      </p>
      {error && <p role="alert">{error}</p>}
    </>
  );
}
