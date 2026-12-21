import { t } from "./locale";
import type { Row } from "./shared";

// Names are stored content. Only UI placeholders follow the interface language.
export function viewName(view?: Row) {
  return view?.title ?? t("目录");
}

export function folderName(node: Row) {
  return node.data.title;
}
