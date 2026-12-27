import React, { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, Check, ChevronDown, Columns2, Link2,
  NotebookPen, Plus, Rows2, Settings2 } from "lucide-react";
import { Nearby, atButton } from "./Nearby";
import { tr, short, Icon } from "./ExplorationCommon";
import { api, type Row } from "./shared";
import { citationsIn, type Citation } from "./explorationReferences";
import { sourceLocation } from "./noteCitation";

type Actions = {
  manage: () => void;
  add: () => void;
  rotate?: () => void;
  stacked?: boolean;
};

function Picker({ reverse = false, count, actions, children }: {
  reverse?: boolean; count: number; actions: Actions;
  children: (close: () => void) => React.ReactNode;
}) {
  const [anchor, set] = useState<ReturnType<typeof atButton> | null>(null);
  const close = () => set(null);
  const title = reverse ? tr("Linked notes", "关联笔记") : tr("Sources", "来源");
  return <>
    <Icon title={title} className={"ex-icon " + (reverse ? "ex-backlinks" : "ex-source-picker")}
      aria-expanded={!!anchor} aria-haspopup="dialog"
      onClick={(e) => set(anchor ? null : atButton(e.currentTarget))}>
      {reverse ? <NotebookPen size={15}/> : <><BookOpen size={14}/>
        <span>{title}</span>{count > 0 && <b>{count}</b>}<ChevronDown size={12}/></>}
    </Icon>
    {anchor && <Nearby anchor={anchor} label={title} close={close} className="ex-link-index">
      <header><strong>{title} · {count}</strong>
        {actions.rotate && <Icon data-companion-layout
          title={actions.stacked ? tr("Side by side", "左右并排") : tr("Stack vertically", "上下排列")}
          onClick={() => { close(); actions.rotate(); }}>
          {actions.stacked ? <Columns2 size={15}/> : <Rows2 size={15}/>}
        </Icon>}
      </header>
      {count > 0 && <div className="ex-index-list">{children(close)}</div>}
      <footer>
        <button data-add-link onClick={() => { close(); actions.add(); }}>
          {reverse ? <Plus size={14}/> : <Link2 size={14}/>}
          {reverse ? tr("New linked note", "新建伴读笔记") : tr("Link source", "关联资料")}
        </button>
        <button onClick={() => { close(); actions.manage(); }}>
          <Settings2 size={14}/>{tr("Manage links", "管理关联")}
        </button>
      </footer>
    </Nearby>}
  </>;
}

function Positions({ items, jump }: { items: Citation[]; jump: (item: Citation) => void }) {
  if (!items.length) return null;
  return <div className="ex-index-locations">
    {items.map((item, i) => <button key={item.from}
      title={item.label + " · " + (i + 1)} onClick={() => jump(item)}>
      {sourceLocation(item.label)?.short || item.label}
    </button>)}
  </div>;
}

export function SourcePicker({ ids, byId, citations, current, actions, open, back, forward }: {
  ids: string[]; byId: Map<string, Row>; citations: Citation[]; current?: string;
  actions: Actions; open: (id: string, focus?: Row) => void; back?: () => void; forward?: () => void;
}) {
  return <div className="ex-cites">
    {(back || forward) && <div className="ex-visit">
      <Icon title={tr("Previous citation", "上一处引用")} disabled={!back} onClick={back}><ArrowLeft size={14}/></Icon>
      <Icon title={tr("Next citation", "下一处引用")} disabled={!forward} onClick={forward}><ArrowRight size={14}/></Icon>
    </div>}
    <Picker count={ids.length} actions={actions}>{close => ids.map(id => {
      const src = byId.get(id);
      const items = citations.filter(c => c.id === id);
      const label = src?.title || src?.file || tr("Source unavailable", "来源不可用");
      return <section key={id}>
        <button className="ex-index-entry" title={label} disabled={!src}
          aria-current={current === id} onClick={() => { close(); open(id, items[0]?.focus); }}>
          <BookOpen size={14}/><span>{label}</span>
          {items.length > 0 && <small>{items.length}</small>}{current === id && <Check size={14}/>}
        </button>
        {src && <Positions items={items} jump={item => { close(); open(id, item.focus); }}/>}
      </section>;
    })}</Picker>
  </div>;
}

// Only fetch unopened notes when the user actually asks for their backlinks.
function NoteEntry({ note, base, source, text, current, open }: {
  note: Row; base: string; source: string; text?: string; current: boolean;
  open: (item?: Citation) => void;
}) {
  const [body, set] = useState<string>();
  const [error, fail] = useState("");
  useEffect(() => {
    if (text != null) return;
    let live = true;
    api(base + "/notes/" + note.id).then(n => { if (live) set(n.text); })
      .catch(e => { if (live) fail(e.message); });
    return () => { live = false; };
  }, [base, note.id, note.version, text != null]);
  const items = citationsIn(text ?? body ?? "").filter(c => c.id === source);
  return <section>
    <button className="ex-index-entry" title={note.name} aria-current={current} onClick={() => open()}>
      <NotebookPen size={14}/><span>{short(note.name)}</span>
      {items.length > 0 && <small>{items.length}</small>}{current && <Check size={14}/>}
    </button>
    {error && <small role="alert">{error}</small>}
    <Positions items={items} jump={open}/>
  </section>;
}

export function NotePicker({ notes, base, source, current, sessions, actions, open }: {
  notes: Row[]; base: string; source: string; current?: string; sessions: Record<string, any>;
  actions: Actions; open: (note: string, item?: Citation) => void;
}) {
  return <Picker reverse count={notes.length} actions={actions}>{close => notes.map(note =>
    <NoteEntry key={note.id} {...{ note, base, source }} current={current === note.id}
      text={sessions[note.id]?.row ? sessions[note.id].value : undefined}
      open={item => { close(); open(note.id, item); }}/>
  )}</Picker>;
}
