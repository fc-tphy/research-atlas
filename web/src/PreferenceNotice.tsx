import React, { useEffect, useState } from "react";
import { Check, CircleAlert, RefreshCw, X } from "lucide-react";
import { tr } from "./writingUtils";

// A fixed-height sticky layer keeps the current control under the pointer.
// Fast commands finish before any progress UI is painted.
export function PreferenceNotice({
  busy = "",
  notice = "",
  error = "",
  dismiss,
}: {
  busy?: string;
  notice?: string;
  error?: string;
  dismiss: () => void;
}) {
  const [progress, show] = useState(false);
  useEffect(() => {
    if (!busy) {
      show(false);
      return;
    }
    const timer = window.setTimeout(() => show(true), 300);
    return () => window.clearTimeout(timer);
  }, [busy]);
  // Leave errors and file paths available to inspect or copy. Short success
  // messages should not permanently cover the bottom of a scrolled view.
  const [reading, pause] = useState(false);
  const close = React.useRef(dismiss);
  React.useLayoutEffect(() => {
    close.current = dismiss;
  });
  useEffect(() => {
    if (
      busy ||
      error ||
      !notice ||
      reading ||
      notice.includes("/") ||
      notice.includes("\n")
    )
      return;
    const timer = window.setTimeout(() => close.current(), 6000);
    return () => window.clearTimeout(timer);
  }, [busy, error, notice, reading]);
  const message = error || notice || (progress && busy);
  useEffect(() => {
    if (!message) pause(false);
  }, [message]);
  return (
    <div className="preference-feedback">
      {message && (
        <div
          className="st-notice"
          role={error ? "alert" : "status"}
          onMouseEnter={() => pause(true)}
          onMouseLeave={() => pause(false)}
          onFocus={() => pause(true)}
          onBlur={() => pause(false)}
        >
          {error ? (
            <CircleAlert size={16} />
          ) : busy ? (
            <RefreshCw size={15} className="st-spin" />
          ) : (
            <Check size={16} />
          )}
          <span>{message}</span>
          {!busy && (
            <button
              type="button"
              aria-label={tr("Dismiss", "关闭")}
              onClick={dismiss}
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
