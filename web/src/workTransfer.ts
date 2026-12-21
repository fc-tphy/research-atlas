export type TransferMode = "copy" | "move";

export interface WorkTransfer {
  library: string;
  source: { view: string; node: string; recursive: boolean };
  works: string[];
}

const catalogItems = "application/x-atlas-catalog-items";
const workList = "application/x-atlas-works";
const singleWork = "application/x-atlas-work";

export function hasWorkDrag(data: DataTransfer) {
  return [catalogItems, workList, singleWork].some((type) =>
    data.types.includes(type),
  );
}

export function writeWorkDrag(data: DataTransfer, payload: WorkTransfer) {
  data.effectAllowed = "copyMove";
  data.setData(catalogItems, JSON.stringify(payload));
}

export function readWorkDrag(
  data: DataTransfer,
  library: string,
): WorkTransfer | null {
  try {
    const tagged = data.getData(catalogItems);
    if (tagged) {
      const item = JSON.parse(tagged);
      if (
        item.library !== library ||
        typeof item.source?.view !== "string" ||
        typeof item.source.node !== "string" ||
        typeof item.source.recursive !== "boolean" ||
        !Array.isArray(item.works) ||
        !item.works.length ||
        !item.works.every((w: unknown) => typeof w === "string" && w)
      )
        return null;
      return item;
    }
    const list = data.getData(workList);
    const ids = list ? JSON.parse(list) : [data.getData(singleWork)];
    if (
      Array.isArray(ids) &&
      ids.length &&
      ids.every((id) => typeof id === "string" && id)
    )
      return {
        library,
        source: { view: "", node: "", recursive: false },
        works: [...new Set<string>(ids)],
      };
  } catch {}
  return null;
}
