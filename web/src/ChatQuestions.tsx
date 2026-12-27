import { ChatText } from "./ChatText";
import React, { useRef, useState } from "react";
import { ArrowUp, Check, Pencil } from "lucide-react";
import { t } from "./locale";
import type { Row } from "./shared";
import "./chatQuestions.css";

type Question = {
  title: string;
  options: { label: string; description?: string }[];
};

// The transcript stays portable as text. Only the live question is replaced
// with controls. Never intercept links or add controls to notes or quotations.
export function replyText(text: string, card?: Row) {
  if (!card?.text || !text?.trimEnd().endsWith(card.text.trimEnd()))
    return text;
  return text.trimEnd().slice(0, -card.text.trimEnd().length) + card.prefix;
}

export function QuestionHistory({ items }: { items?: Row[] }) {
  return items?.map((item, index) => (
    <div key={index} className="chat-answered" dir="auto">
      <ChatText text={item.title} />
      <div className="cx-user" dir="auto">
        <ChatText text={item.answer} />
      </div>
    </div>
  ));
}

export function ChatQuestions({
  items,
  onReply,
  disabled,
}: {
  items: Question[];
  onReply: (answers: string[]) => Promise<void>;
  disabled?: boolean;
}) {
  const [selection, set] = useState<(number | undefined)[]>(() =>
    items.map((q) => (q.options.length ? undefined : -1)),
  );
  const [custom, type] = useState<Record<number, string>>({});
  const [error, fail] = useState("");
  const lock = useRef(false);
  const [sending, mark] = useState(false);
  const answers = items.map((q, i) =>
    selection[i] === -1
      ? custom[i]?.trim() || ""
      : q.options[selection[i]]?.label || "",
  );
  const ready = !sending && !disabled && answers.every(Boolean);
  async function submit() {
    if (!ready || lock.current) return;
    lock.current = true;
    mark(true);
    fail("");
    try {
      await onReply(answers);
    } catch (e) {
      fail(t(e.message));
      lock.current = false;
      mark(false);
    }
  }
  return (
    <div className="chat-questions" onKeyDown={(e) => e.stopPropagation()}>
      {items.map((q, i) => {
        const select = (value: number) =>
          set((old) => old.map((v, index) => (i === index ? value : v)));
        const edit = (value: string) => type((old) => ({ ...old, [i]: value }));
        return (
          <fieldset key={i} disabled={sending}>
            <legend dir="auto"><ChatText text={q.title} /></legend>
            {q.options.map((opt, n) => (
              <button
                key={n}
                type="button"
                dir="auto"
                className="chat-option"
                aria-pressed={selection[i] === n}
                onClick={() => select(n)}
              >
                <span className="choice-mark">
                  {selection[i] === n && <Check size={12} />}
                </span>
                <span>
                  <ChatText text={opt.label} />
                  {opt.description && <small><ChatText text={opt.description} /></small>}
                </span>
              </button>
            ))}
            {selection[i] === -1 && (
              <textarea
                rows={2}
                dir="auto"
                maxLength={48000}
                autoFocus={!!q.options.length}
                placeholder={t("输入回答…")}
                aria-label={q.title}
                value={custom[i] || ""}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    (e.metaKey || e.ctrlKey) &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
            )}
            <div className="choice-actions">
              {selection[i] !== -1 && (
                <button
                  type="button"
                  className="choice-write"
                  onClick={() => {
                    edit(answers[i]);
                    select(-1);
                  }}
                >
                  <Pencil size={12} />
                  {t(selection[i] === undefined ? "自己填写" : "修改回答")}
                </button>
              )}
              {i === items.length - 1 && (
                <button
                  type="button"
                  className="choice-send"
                  disabled={!ready}
                  onClick={submit}
                >
                  {t(sending ? "正在提交…" : "发送回答")}
                  <ArrowUp size={13} />
                </button>
              )}
            </div>
          </fieldset>
        );
      })}
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
