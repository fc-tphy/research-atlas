import React from "react";
import { ChevronDown } from "lucide-react";

type Props = {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  onFocus?: () => void;
  disabled?: boolean;
  className?: string;
};

export function RuntimeLabel({ label }: { label: string }) {
  const version = /\bPython\s+\d+(?:\.\d+)+\b/i.exec(label);
  if (!version) return <>{label}</>;
  return (
    <span className="rs-version-label">
      {version.index > 0 && (
        <span className="rs-version-extra">
          {label.slice(0, version.index)}
        </span>
      )}
      <span className="rs-version">{version[0]}</span>
      {version.index + version[0].length < label.length && (
        <span className="rs-version-extra">
          {label.slice(version.index + version[0].length)}
        </span>
      )}
    </span>
  );
}

export default function ResearchToolbarSelect({
  label,
  value,
  options,
  onChange,
  onFocus,
  disabled,
  className = "",
}: Props) {
  const current = options.find((item) => item.value === value)?.label || value;
  return (
    <span className={"rs-toolbar-select " + className}>
      <span className="rs-choice-text" aria-hidden="true">
        <RuntimeLabel label={current} />
      </span>
      <ChevronDown aria-hidden="true" size={12} />
      <select
        aria-label={label}
        title={current}
        value={value}
        disabled={disabled}
        onFocus={onFocus}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </select>
    </span>
  );
}
