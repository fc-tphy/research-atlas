import type { Row } from "./shared";

// Folder lists are immutable response snapshots. Keep the order supplied by
// the catalog, and let the index go as soon as the list is no longer in use.
function buildIndex(nodes: readonly Row[]) {
  const byId = new Map<string, Row>();
  const branches = new Map<string | null, Row[]>();
  for (const node of nodes) {
    byId.set(node.id, node);
    const parent = node.parent || null;
    const branch = branches.get(parent);
    if (branch) branch.push(node);
    else branches.set(parent, [node]);
  }
  function path(id: string) {
    const chain: Row[] = [];
    const seen = new Set<string>();
    for (let n = byId.get(id); n && !seen.has(n.id); n = byId.get(n.parent)) {
      seen.add(n.id);
      chain.push(n);
    }
    return chain.reverse();
  }
  return {
    byId: byId as ReadonlyMap<string, Row>,
    children: (id: string | null): readonly Row[] => branches.get(id || null) ?? empty,
    path,
  };
}

const empty: readonly Row[] = [];
const snapshots = new WeakMap<readonly Row[], ReturnType<typeof buildIndex>>();
export function folderIndex(nodes: readonly Row[] = empty) {
  let index = snapshots.get(nodes);
  if (!index) {
    index = buildIndex(nodes);
    snapshots.set(nodes, index);
  }
  return index;
}
