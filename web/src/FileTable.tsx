import React, { useMemo, useState } from "react";
import { fileChatAction, useDesk } from "./workspaceUI";
import "./file-preview.css";
import { tr } from "./writingUtils";
import { t } from "./locale";

// Read complete records, including newlines inside quoted fields. Only materialize
// the visible part of a large research dataset.
export function readRows(text: string, separator: string, limit: number) {
  const rows: string[][] = [];
  let row: string[] = [],
    field = "",
    quoted = false,
    pos = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; pos < text.length && rows.length < limit; pos++) {
    const ch = text[pos];
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (text[pos + 1] === '"') {
        field += '"';
        pos++;
      } else quoted = false;
    } else if (!field && ch === '"') quoted = true;
    else if (ch === separator) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[pos + 1] === "\n") pos++;
      rows.push([...row, field]);
      row = [];
      field = "";
    } else field += ch;
  }
  if (
    pos === text.length &&
    (row.length || field.length || (pos && !/[\r\n]$/.test(text)))
  )
    rows.push([...row, field]);
  return { rows, more: pos < text.length };
}

export default function FileTable({
  text,
  separator,
  source,
}: {
  text: string;
  separator: string;
  source: () => void;
}) {
  const desk = useDesk();
  const [error, fail] = useState("");
  const copy = (data: string) =>
    navigator.clipboard.writeText(data).then(
      () => fail(""),
      () => fail(tr("Unable to copy", "复制失败")),
    );
  const quote = (s: string) =>
    /["\n\r]/.test(s) || s.includes(separator)
      ? '"' + s.replaceAll('"', '""') + '"'
      : s;
  function cellMenu(
    e: React.MouseEvent<HTMLTableCellElement>,
    i: number,
    j: number,
  ) {
    e.preventDefault();
    const selected = window.getSelection();
    const picked =
      selected && e.currentTarget.contains(selected.anchorNode)
        ? selected.toString()
        : "";
    const send = fileChatAction(desk, e.currentTarget, picked);
    desk.setMenu({
      origin: e.currentTarget,
      x: e.clientX,
      y: e.clientY,
      editor: true,
      actions: [
        ...(send ? [send] : []),
        ...(picked
          ? [
              {
                label: tr("Copy selected text", "复制选中文字"),
                run: () => copy(picked),
              },
            ]
          : []),
        {
          label: tr("Copy value", "复制单元格值"),
          run: () => copy(rows[i][j]),
        },
        {
          label: tr("Copy row", "复制整行"),
          run: () => copy(rows[i].map(quote).join(separator)),
        },
        {
          label: tr("Copy column", "复制整列"),
          run: () => {
            const all = more ? readRows(text, separator, Infinity).rows : rows;
            return copy(all.map((row) => quote(row[j] ?? "")).join("\n"));
          },
        },
        { label: tr("Edit source", "编辑源码"), divider: true, run: source },
      ],
    });
  }
  const [limit, setLimit] = useState(101);
  const { rows, more } = useMemo(
    () => readRows(text, separator, limit),
    [text, separator, limit],
  );
  return (
    <div className="rs-data-table">
      {error && <div role="alert">{error}</div>}
      <table aria-label={t("表格预览")}>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i}>
              <th scope="row">{i + 1}</th>
              {row.map((field, j) => (
                <td
                  key={j}
                  title={field}
                  onContextMenu={(e) => cellMenu(e, i, j)}
                >
                  {field}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {more && (
        <button onClick={() => setLimit((n) => n + 100)}>
          {t("显示更多行")}
        </button>
      )}
    </div>
  );
}
