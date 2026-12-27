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

export function ApprovalScope({ value, onChange, disabled, project, siteControl }: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  project?: string;
  siteControl?: boolean;
}) {
  const zh = currentLanguage() === "zh";
  const modifier = siteControl ? "site_action" : "project";
  const duration = value === modifier ? "all_chats" : value;
  return (
    <>
      <select
        className="approval-scope"
        aria-label={zh ? "授权期限" : "Permission duration"}
        value={duration}
        disabled={disabled}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        {["once", "conversation", "all_chats"].map(scope =>
          <option key={scope} value={scope}>{consentLabel(scope)}</option>
        )}
      </select>
      {duration === "all_chats" && (project || siteControl) && (
        <label className="approval-modifier">
          <input type="checkbox" checked={value === modifier} disabled={disabled}
            onChange={e => onChange(e.currentTarget.checked ? modifier : "all_chats")} />
          {siteControl
            ? zh ? "包括本站所有控件上的同类操作" : "Include this action on all controls on this site"
            : project}
        </label>
      )}
    </>
  );
}
