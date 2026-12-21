import type { Row } from "./shared";

export const groupColors = {
  sage: "绿色",
  blue: "蓝色",
  amber: "黄色",
  rose: "粉色",
  violet: "紫色",
  cyan: "青色",
  coral: "红色",
  orange: "橙色",
  grey: "灰色",
};
export const colors = Object.keys(groupColors);
export function nextColor(groups: Row[]) {
  const counts = new Map(colors.map((c) => [c, 0]));
  for (const { color } of groups)
    counts.set(color, (counts.get(color) || 0) + 1);
  return colors.reduce((best, c) =>
    counts.get(c) < counts.get(best) ? c : best,
  );
}

// A strip contains both group headers and tabs. Keep the full order even when
// a group is collapsed. An empty group is still a valid drop target.
export type Block = { id: string; group?: Row; tabs: Row[] };
export function tabBlocks(
  tabs: Row[],
  groups: Row[],
  rail: string[] = [],
): Block[] {
  const blocks = new Map<string, Block>();
  for (const group of groups) {
    if (!group.closed) blocks.set(group.id, { id: group.id, group, tabs: [] });
  }
  const rank = new Map(rail.map((id, i) => [id, i]));
  for (const tab of tabs) {
    const parent = blocks.get(tab.group_id);
    if (parent) parent.tabs.push(tab);
    else blocks.set(tab.id, { id: tab.id, tabs: [tab] });
  }
  // New groups take the location of their first tab. Older workspaces have
  // only the file order, which is also used for tabs opened via the CLI.
  for (const tab of tabs) if (!rank.has(tab.id)) rank.set(tab.id, rank.size);
  const position = (block: Block) =>
    rank.get(block.id) ?? rank.get(block.tabs[0]?.id) ?? Infinity;
  return [...blocks.values()].sort((a, b) => position(a) - position(b));
}

function ids(block: Block) {
  const tabs = block.tabs.map((t) => t.id as string);
  return block.group ? [block.id, ...tabs] : tabs;
}
export function arrangeStrip(
  blocks: Block[],
  moving: string[],
  group?: string,
  target?: string,
  after = false,
) {
  const selected = new Set(moving);
  if (target && selected.has(target)) return;
  const rows = blocks.flatMap(ids).filter((id) => !selected.has(id));
  if (group && !target) {
    const dest = blocks.find((b) => b.id === group);
    if (!dest) return;
    target = ids(dest)
      .filter((id) => !selected.has(id))
      .at(-1);
    after = true;
  }
  const pos = target ? rows.indexOf(target) : rows.length;
  if (pos < 0) return;
  rows.splice(pos + Number(after), 0, ...moving);
  return { op: "arrange_tabs", rail: rows, tabs: moving, group: group || null };
}

export function arrangeGroup(
  blocks: Block[],
  id: string,
  dest: string,
  after: boolean,
) {
  const item = blocks.find((b) => b.id === id);
  if (!item?.group || dest === id) return;
  const rest = blocks.filter((b) => b !== item);
  const index = dest ? rest.findIndex((b) => b.id === dest) : rest.length;
  if (index < 0) return;
  rest.splice(index + Number(after), 0, item);
  return { op: "arrange_tabs", rail: rest.flatMap(ids), tabs: [] };
}
