import React, { useState } from "react";
import { atButton, Nearby } from "./Nearby";
import { tr } from "./writingUtils";

type Props = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  question?: string;
  action: () => void;
};
export function ConfirmAction({ question, action, children, ...props }: Props) {
  const [anchor, setAnchor] = useState<ReturnType<typeof atButton>>(null);
  const close = () => setAnchor(null);
  return (
    <>
      <button
        type="button"
        {...props}
        onClick={(e) =>
          question ? setAnchor(atButton(e.currentTarget)) : action()
        }
      >
        {children}
      </button>
      {anchor && (
        <Nearby
          anchor={anchor}
          label={question}
          close={close}
          className="wa-confirm"
        >
          <p>{question}</p>
          <div>
            <button type="button" data-initial-focus onClick={close}>
              {tr("Cancel", "取消")}
            </button>
            <button
              type="button"
              className="wa-primary"
              disabled={props.disabled}
              onClick={() => {
                close();
                action();
              }}
            >
              {tr("Confirm", "确认")}
            </button>
          </div>
        </Nearby>
      )}
    </>
  );
}

export function InlineName({
  label,
  initial = "",
  save,
  children,
}: {
  label: string;
  initial?: string;
  save: (value: string) => void;
  children: React.ReactNode;
}) {
  const [editing, edit] = useState(false);
  if (!editing)
    return (
      <button type="button" onClick={() => edit(true)}>
        {children}
      </button>
    );
  return (
    <form
      className="wa-field-name"
      onSubmit={(e) => {
        e.preventDefault();
        const value = String(new FormData(e.currentTarget).get("value")).trim();
        if (value) {
          save(value);
          edit(false);
        }
      }}
    >
      <input
        name="value"
        autoFocus
        placeholder={label}
        aria-label={label}
        defaultValue={initial}
      />
      <button type="submit" className="wa-primary">
        {tr("OK", "确定")}
      </button>
      <button type="button" onClick={() => edit(false)}>
        {tr("Cancel", "取消")}
      </button>
    </form>
  );
}
