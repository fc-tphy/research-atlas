import type { EditorGroup, EditorTab, Layout } from "./researchLayout";
import { nextColor } from "./tabStrip";

// Writing reuses one preview tab for different build targets. Release the
// previous pair without moving the pane or deleting a customized group.
function releasePreview(layout: Layout, pdf: EditorTab): Layout {
  const source = pdf.texPeer;
  const group = layout.groups.find((g) => g.id === pdf.group_id);
  const generated = group?.tex?.source === source;
  const dissolve =
    generated &&
    group.title === group.tex.title &&
    layout.tabs.every(
      (t) => t.group_id !== group.id || t.path === source || t === pdf,
    );
  return {
    ...layout,
    tabs: layout.tabs.map((tab) => {
      if (tab === pdf)
        return {
          ...tab,
          texPeer: undefined,
          group_id: undefined,
        };
      if (tab.path !== source || tab.texPeer !== pdf.path) return tab;
      return {
        ...tab,
        texPeer: undefined,
        group_id:
          dissolve && tab.group_id === group.id ? undefined : tab.group_id,
      };
    }),
    groups: dissolve ? layout.groups.filter((g) => g !== group) : layout.groups,
  };
}

function updateTitle(layout: Layout, source: string, title: string): Layout {
  const group = layout.groups.find(
    (g) =>
      !g.closed &&
      g.tex?.source === source &&
      g.title === g.tex.title &&
      g.title !== title,
  );
  if (!group) return layout;
  return {
    ...layout,
    groups: layout.groups.map((g) =>
      g === group ? { ...g, title, tex: { source, title } } : g,
    ),
  };
}

// Use the actual build association, never a basename match. Only the tab strip
// changes. Existing panes, selection, history and split proportions stay intact.
export function pairTexTabs(
  layout: Layout,
  source: string,
  output: string,
  title: string,
  justBuilt = false,
): Layout {
  let pdf = layout.tabs.find((t) => t.path === output);
  if (pdf?.texPeer && pdf.texPeer !== source) {
    layout = releasePreview(layout, pdf);
    pdf = layout.tabs.find((t) => t.path === output);
  }
  // Reading an old result (including during restore, polling and auto-save)
  // can update a name but must not open tabs or create groups.
  if (!source || !title) return layout;
  if (!justBuilt) return updateTitle(layout, source, title);
  const tex = layout.tabs.find((t) => t.path === source);
  if (!tex && !pdf) {
    // A build started from a chapter can finish with neither main tab open.
    if (
      layout.groups.some(
        (g) => g.closed && g.saved?.some((t) => t.path === source),
      )
    )
      return layout;
  }
  // A rebuild preserves a manual move or ungroup, but may restore a
  // deliberately closed output when the user asks for a fresh one.
  if (tex?.texPeer === output && pdf?.texPeer === source)
    return updateTitle(layout, source, title);

  // Follow a renamed file or a legacy run path in its existing output tab.
  if (!pdf && tex?.texPeer && tex.texPeer !== output) {
    pdf = layout.tabs.find(
      (t) => t.path === tex.texPeer && t.texPeer === source,
    );
    if (pdf) {
      return updateTitle(
        {
          ...layout,
          tabs: layout.tabs.map((t) =>
            t === pdf
              ? { ...t, path: output }
              : t === tex
                ? { ...t, texPeer: output }
                : t,
          ),
        },
        source,
        title,
      );
    }
  }
  const tabs = [...layout.tabs];
  const add = (path: string) => {
    const tab: EditorTab = { id: crypto.randomUUID(), path };
    tabs.push(tab);
    return tab;
  };
  const src = tex || add(source);
  const result = pdf || add(output);
  let groups = layout.groups;
  let groupId = src.group_id || result.group_id;
  if (!groupId) {
    const group: EditorGroup = {
      id: crypto.randomUUID(),
      title,
      color: nextColor(groups),
      tex: { source, title },
    };
    groups = [...groups, group];
    groupId = group.id;
  }
  // Prefer an existing group. Never merge two groups the user made.
  const files = tabs.map((t) => {
    if (t === src)
      return { ...t, group_id: t.group_id || groupId, texPeer: output };
    if (t === result)
      return { ...t, group_id: t.group_id || groupId, texPeer: source };
    return t;
  });
  if (!result.group_id && !src.group_id) {
    const [placed] = files.splice(tabs.indexOf(result), 1);
    files.splice(files.findIndex((t) => t.id === src.id) + 1, 0, placed);
  }
  return updateTitle({ ...layout, tabs: files, groups }, source, title);
}
