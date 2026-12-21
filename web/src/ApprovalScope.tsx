import React from "react";
import { currentLanguage } from "./locale";

export function consentLabel(scope: string) {
  const zh = currentLanguage() === "zh";
  switch (scope) {
    case "once": return zh ? "仅这一次" : "Allow once";
    case "conversation": return zh ? "一直允许 · 本次对话" : "Always allow in this chat";
    case "all_chats": return zh ? "一直允许 · 所有对话" : "Always allow in all chats";
    default: return "";
  }
}

export function ApprovalScope({ value, onChange, disabled, project }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  project?: string;
}) {
  return (
    <select
      className="approval-scope"
      aria-label={currentLanguage() === "zh" ? "授权期限" : "Permission duration"}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.currentTarget.value)}
    >
      <option value="once">{consentLabel("once")}</option>
      <option value="conversation">{consentLabel("conversation")}</option>
      {project && <option value="project">{project}</option>}
      <option value="all_chats">{consentLabel("all_chats")}</option>
    </select>
  );
}
