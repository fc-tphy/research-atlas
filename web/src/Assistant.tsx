import { ChatText } from "./ChatText";
import { visiblePoll } from "./visiblePoll";
import { moveInMenu } from "./menuInteraction";
import { TransferStatus } from "./ActionPermissions";
import { Nearby, NearbyTitle, atButton } from "./Nearby";
import { ChatQuestions, QuestionHistory, replyText } from "./ChatQuestions";
import { ThemeProposal } from "./appearance";
import { imagePalette } from "./imagePalette";
import { useScreenRuntime } from "./runtimeScreen";
import { permissionScreen, usePermissionScreen } from "./permissionScreen";
import { editorScreen, sharedFrame, useLiveEditor, useSharing, stopSharing } from "./liveContext";
import { LocationRequest, openFileAccess } from "./ResearchAccessPanel";
import { notifyConnections, openModelSettings, useConnections, useModelCatalog } from "./modelCatalog";
import { AiMark, contentLanguage, useDesk } from "./workspaceUI";
import { t } from "./locale";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileText,
  FolderOpen,
  Gauge,
  History,
  LoaderCircle,
  Paperclip,
  Palette,
  Pencil,
  RefreshCw,
  Plus,
  Search,
  SquarePen,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { api, ErrorLine, L, Row, stamp, useLoad } from "./shared";
import { AccountLimits, ConversationUsage, dollars } from "./ChatUsage";
import { authenticationHint, OperationSummary, TurnDetails } from "./TurnDetails";
import { AddSelectionToChat, ChatQuotes, copyChatMath, mergeQuotes, rememberMessage, selectedMathText } from "./ChatQuotes";
import {
  ChatDraft,
  draftEntry,
  effortLabel,
  forgetDraft,
  flushDraft,
  resolveDraft,
  retainDraft,
  saveDraft,
} from "./chatDraft";
import "./codex-panel.css";
import { hasWorkDrag, readWorkDrag } from "./workTransfer";
import { onDemand } from "./onDemand";
const Answer = onDemand(
  () => import("./Answer"),
  ({ run }) => <div className="answer">{run.answer}</div>,
);
const busy = (status: string) =>
  ["running", "queued", "waiting"].includes(status);
// A duplicated browser tab gets its own view. A reload can keep publishing the turn it started.
const screenClient = (() => {
  const key = "atlas-chat-screen-client";
  const reload = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming)?.type === "reload";
  const id = (reload && sessionStorage.getItem(key)) || crypto.randomUUID();
  sessionStorage.setItem(key, id);
  return id;
})();
let screenSequence = 0;
const nextScreenSequence = () => screenSequence = Math.max(Date.now(), screenSequence + 1);
const noSelection = (s: any) =>
  !s?.text &&
  !s?.locator &&
  !s?.batch?.length &&
  !s?.anchors?.length &&
  !s?.clearLocator &&
  !s?.projectPaths?.length && !s?.libraryWorks?.length && !s?.originals?.length;

function draftClips(d: ChatDraft): Row[] {
  const legacy = d.clip || d.selection;
  return d.clips ?? (legacy ? [legacy] : []);
}

function IconButton({ label, children, onClick, ...rest }: any) {
  return (
    <button
      type="button"
      className="cx-icon"
      title={t(label)}
      aria-label={t(label)}
      onClick={onClick}
      {...rest}
    >
      {children}
    </button>
  );
}
function AttachmentChip({
  label,
  original,
  icon,
  remove,
  preview,
  expanded,
  controls,
}: {
  label: string;
  original?: boolean;
  icon?: React.ReactNode;
  remove: () => void;
  preview?: React.MouseEventHandler<HTMLButtonElement>;
  expanded?: boolean;
  controls?: string;
}) {
  const content = (
    <>
      {icon || <Paperclip size={12} />}
      <span>{label}</span>
    </>
  );
  return (
    <div className={"cx-chip" + (original ? " cx-original" : "")}>
      {preview ? (
        <button
          type="button"
          className="cx-chip-label cx-clip-trigger"
          title={t("预览选区附件")}
          aria-label={t("预览选区附件")}
          aria-haspopup="dialog"
          aria-expanded={expanded}
          aria-controls={expanded ? controls : undefined}
          onClick={preview}
        >
          {content}
        </button>
      ) : (
        <div className="cx-chip-label" title={label}>
          {content}
        </div>
      )}
      <button
        type="button"
        className="cx-chip-remove"
        title={t("移除附件")}
        aria-label={t("移除附件 {name}", { name: label })}
        onClick={remove}
      >
        <X size={11} />
      </button>
    </div>
  );
}
function ClipPreview({
  anchor,
  id,
  clip,
  close,
}: {
  anchor: ReturnType<typeof atButton>;
  id: string;
  clip: Row;
  close: () => void;
}) {
  const locator = clip.locator || {};
  const page =
    clip.projectPdf?.page || locator.printed_page_label ||
    (Number.isInteger(locator.pdf_page_index)
      ? locator.pdf_page_index + 1
      : null);
  const source = [
    clip.projectPdf?.path || clip.origin?.obj?.title || clip.origin?.context?.reader?.filename,
    page != null ? t("第 {n} 页", { n: page }) : locator.section,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Nearby floating preferAbove anchor={anchor} id={id} className="cx-clip-preview" label={t("选区附件")} close={close}>
      <NearbyTitle closeLabel={t("关闭预览")}>
        <strong>{clip.image ? t("框选图像") : t("选区附件")}</strong>
      </NearbyTitle>
      {source && <small>{source}</small>}
      {clip.image && <img src={clip.image} alt={t("框选图像")} />}
      {(locator.quote || (!clip.image && clip.text)) && (
        <blockquote>{locator.quote || clip.text}</blockquote>
      )}
    </Nearby>
  );
}
function HistoryView({
  workspace,
  remoteRevision,
  active,
  choose,
  back,
  notify,
  onDeleted,
}: any) {
  const [q, Q] = useState(""),
    [archived, A] = useState(false),
    [rows, R] = useState<Row[] | null>(null),
    [next, N] = useState<number | null>(null),
    [rev, U] = useState(0),
    [editing, E] = useState(""),
    [confirming, confirm] = useState(""),
    [removing, setRemoving] = useState(false),
    [name, Name] = useState(""),
    [err, Err] = useState("");
  const url = "chat/" + workspace + "/conversations";
  useEffect(() => {
    let live = true;
    api(url + "?q=" + encodeURIComponent(q) + "&archived=" + archived)
      .then((x) => {
        if (live) {
          R(x.items);
          N(x.next);
        }
      })
      .catch((e) => live && Err(e.message));
    return () => {
      live = false;
    };
  }, [url, q, archived, rev, remoteRevision]);
  async function edit(id: string, p: Row) {
    try {
      await api(url + "/" + id, "PATCH", p);
      U((x) => x + 1);
      E("");
      notify(id, p);
    } catch (e) {
      Err(e.message);
    }
  }
  function cancelDelete() {
    confirm("");
    requestAnimationFrame(() =>
      document.getElementById("delete-chat-" + confirming)?.focus(),
    );
  }
  async function remove(id: string) {
    if (removing) return;
    setRemoving(true);
    Err("");
    try {
      await api(url + "/" + id, "DELETE");
    } catch (e) {
      if (e.status !== 404) {
        Err(e.message);
        setRemoving(false);
        return;
      }
    }
    R((old) => old?.filter((row) => row.id !== id) ?? null);
    confirm("");
    setRemoving(false);
    U((x) => x + 1);
    onDeleted(id);
  }
  return (
    <div className="cx-history">
      <div className="cx-history-top">
        <IconButton label={t("返回对话")} onClick={back}>
          <ArrowLeft size={16} />
        </IconButton>
        <strong>{t("对话历史")}</strong>
        <span className="spacer" />
        <IconButton
          label={archived ? t("查看最近对话") : t("查看已归档对话")}
          aria-pressed={archived}
          onClick={() => {
            confirm("");
            E("");
            A(!archived);
          }}
        >
          <Archive size={15} />
        </IconButton>
      </div>
      <label className="cx-search">
        <Search size={15} />
        <input
          autoFocus
          placeholder={t("搜索此模块的对话")}
          aria-label={t("搜索对话")}
          value={q}
          onChange={(e) => {
            confirm("");
            Q(e.target.value);
          }}
        />
      </label>
      <ErrorLine text={err} />
      <div className="cx-list-caption">
        {t(archived ? "已归档" : "最近对话")}
      </div>
      <div className="cx-history-scroll" aria-busy={rows === null}>
        {rows?.length === 0 && (
          <p className="cx-muted">{t(q ? "没有匹配的对话" : "暂无对话")}</p>
        )}
        {rows?.map((r) => (
          <div
            className={"cx-history-row " + (r.id === active ? "selected" : "")}
            key={r.id}
          >
            {confirming === r.id ? (
              <div
                className="cx-delete-confirm"
                role="group"
                aria-label={t("删除对话")}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && !removing) cancelDelete();
                }}
              >
                <span>
                  {t("永久删除「{name}」？", {
                    name: r.title,
                  })}
                </span>
                {busy(r.status) && <small>{t("删除时将停止当前任务。")}</small>}
                <div>
                  <button
                    type="button"
                    disabled={removing}
                    autoFocus
                    onClick={cancelDelete}
                  >
                    {t("取消")}
                  </button>
                  <button
                    type="button"
                    className="cx-danger"
                    disabled={removing}
                    onClick={() => remove(r.id)}
                  >
                    {t("永久删除")}
                  </button>
                </div>
              </div>
            ) : editing === r.id ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  edit(r.id, { title: name });
                }}
              >
                <input
                  autoFocus
                  value={name}
                  aria-label={t("对话名称")}
                  onChange={(e) => Name(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") E("");
                  }}
                />
                <button aria-label={t("保存名称")}>
                  <Check size={15} />
                </button>
              </form>
            ) : (
              <>
                <button
                  className="cx-history-item"
                  disabled={archived}
                  onClick={() => choose(r.id)}
                >
                  <span translate="no">{r.title}</span>
                  <small>
                    {stamp(r.updated)}
                    {busy(r.status) ? " · " + t("运行中") : ""}
                  </small>
                </button>
                <div className="cx-row-actions">
                  {!archived && (
                    <IconButton
                      label={t("重命名对话")}
                      onClick={() => {
                        E(r.id);
                        Name(r.title);
                      }}
                    >
                      <Pencil size={13} />
                    </IconButton>
                  )}
                  <IconButton
                    label={archived ? t("恢复对话") : t("归档对话")}
                    onClick={() => edit(r.id, { archived: !archived })}
                  >
                    {archived ? (
                      <ArchiveRestore size={14} />
                    ) : (
                      <Archive size={14} />
                    )}
                  </IconButton>
                  <IconButton
                    id={"delete-chat-" + r.id}
                    label="删除对话"
                    disabled={removing}
                    onClick={() => {
                      confirm(r.id);
                      E("");
                      Err("");
                    }}
                  >
                    <Trash2 size={14} />
                  </IconButton>
                </div>
              </>
            )}
          </div>
        ))}
        {next != null && (
          <button
            className="cx-text"
            onClick={async () => {
              try {
                const x = await api(
                  url +
                    "?q=" +
                    encodeURIComponent(q) +
                    "&archived=" +
                    archived +
                    "&offset=" +
                    next,
                );
                R([...rows, ...x.items]);
                N(x.next);
              } catch (e) {
                Err(e.message);
              }
            }}
          >
            {t("更多对话")}
          </button>
        )}
      </div>
    </div>
  );
}
function SentFiles({ message, base, steer = "" }: {message: Row; base:string; steer?:string}) {
  const files: string[] = message.sent_files || message.files || [];
  const originals: Row[] = message.originals || [];
  const text = message.sent_text as string;
  const count = message.crops || 0;
  if (!files.length && !originals.length && !text && !count) return null;
  return <div className="cx-sent-files">
    {originals.map(a => <a key={a.asset_id} title={a.name} target="_blank" rel="noreferrer"
      href={"/api/v1/assets/" + encodeURIComponent(a.asset_id) + "/file"}><Paperclip size={12}/>{a.name}</a>)}
    {files.map(name => <a key={name} title={name} target="_blank" rel="noreferrer"
      href={base + "/file?path=" + encodeURIComponent(name)}><Paperclip size={12}/>{name.replace(/^@project\/[a-f0-9]{24}\//, "")}</a>)}
    {Array.from({length:count}, (_, index) => {
      const url = base + "/selection?index=" + index + "&steer=" + encodeURIComponent(steer);
      return <a key={index} target="_blank" rel="noreferrer" href={url}><img loading="lazy" src={url} alt={t("选区") + " " + (index+1)}/></a>;
    })}
    {text && <details><summary>{text.slice(0, 64)}{text.length>64?"…":""}</summary>{text}</details>}
  </div>
}

function Turn({ r, url, open, refresh, fail, attach, restore, getScreen, question, onReply, replyDisabled, onContinue, latest }: any) {
  const [copied, CopyOK] = useState(false);
  const running = busy(r.status);
  const answer = r.answer || (running ? r.stream : r.partial);
  const steers = new Map<string, Row>((r.steers || []).map((m: Row) => [m.id, m]));
  const timeline: Row[] = r.timeline ?? [
    ...Array.from(steers.keys(), (steer) => ({ steer })),
    ...(answer ? [{ key: "answer", text: answer }] : []),
  ];
  const activity: Row[] = r.activity || [];
  const destinations = new Map<string, Row>();
  for (const { open: item } of activity) {
    if (!item?.id) continue;
    const previous = destinations.get(item.id);
    if (!previous?.location || item.location?.page != null) destinations.set(item.id, item);
  }
  const pendingApprovals = activity.filter(e => e.kind === "approval" && !e.decision && running);
  const accountStep = latest && !pendingApprovals.length
    ? activity.slice().reverse().find(e => e.auth_hint || e.service === "browser" ||
        ["site_browser", "online_request", "forge_request", "git_workspace"].includes(e.name))
    : null;
  const byCursor = new Map(activity.map(e => [e.cursor, e]));
  const originals = new Map<string, Row>();
  for (const e of activity)
    for (const a of e.needs_attachment || []) originals.set(a.asset_id, a);
  const requests = [...originals.values()].map((a) => (
    <button
      key={a.asset_id}
      className="cx-access-source"
      onClick={() => attach([a])}
    >
      <Paperclip size={13} aria-hidden="true" />
      {t("附上原件")} · {a.name}
    </button>
  ));
  return (
    <article className="cx-turn" data-run={r.id}>
      <ChatQuotes quotes={r.message_quotes} />
      <div ref={rememberMessage(r.prompt)} className="cx-user" lang={contentLanguage(r.prompt)} data-quote-role="user" data-quote-id={r.id}>
        <ChatText text={r.prompt} />
      </div>
      <SentFiles message={{...r, files:undefined}} base={"/api/v1/" + url + "/turns/" + r.id} />
      {r.operation === "compact" && r.status === "succeeded" && (
        <small className="cx-muted">{t("上下文已压缩")}</small>
      )}
      <QuestionHistory items={r.question_history} />
      {timeline.map((entry, position) => {
        if (entry.operations) return (
          <OperationSummary key={"ops-" + entry.key}
            items={entry.operations.map((id: number) => byCursor.get(id)).filter(Boolean)}
            url={url} open={open} fail={fail} />
        );
        const m = steers.get(entry.steer);
        const body = !m && replyText(entry.live ? answer : entry.text, question);
        if (!m && !body) return null;
        if (!m) return (
          <div ref={rememberMessage(body)} key={"reply-" + position} data-quote-role="assistant" data-quote-id={r.id}>
            <Answer
              streaming={running && (entry.live || position === timeline.length - 1)}
              run={body === r.answer ? r : { ...r, answer: body }}
              open={open}
              chatFileUrl={"/api/v1/" + url + "/turns/" + encodeURIComponent(r.id) + "/file"}
            />
          </div>
        );
        return <div className="cx-steer" key={m.id}>
          <ChatQuotes quotes={m.message_quotes} />
          <div ref={rememberMessage(m.prompt)} className="cx-user" lang={contentLanguage(m.prompt)} data-quote-role="user" data-quote-id={m.id}>
            <ChatText text={m.prompt} />
          </div>
          <small>
            {t(
              {
                pending: "等待送达",
                sending: "正在送达",
                delivered: "已补充到本轮",
                undelivered: "未送达",
                unconfirmed: "未确认送达",
              }[m.state],
            )}
            {m.deferred_approval && " · " + t("已搁置待授权操作")}
          </small>
          <SentFiles message={m} steer={m.id} base={"/api/v1/" + url + "/turns/" + r.id} />
          {m.reason && (
            <div>
              {t(m.reason)}{" "}
              <button className="cx-text" onClick={() => restore(m)}>
                {t("放回输入框")}
              </button>
            </div>
          )}
        </div>;
      })}
      {question && <ChatQuestions key={question.id} items={question.questions} onReply={onReply} disabled={replyDisabled} />}
      {running && r.transfers?.map((transfer:Row)=><TransferStatus key={transfer.id} transfer={transfer} fail={fail} />)}
      {accountStep?.auth_hint && (
        <section className="rs-request website-request chat-verification">
          <strong role="status"><ShieldCheck size={15} />{t("网站需要授权")}</strong>
          {accountStep.target && <bdi translate="no">{accountStep.target}</bdi>}
          <small>{accountStep.auth_hint === "login" ? t("请连接或重新登录对应账号，然后回到对话继续。") : authenticationHint(accountStep.auth_hint)}</small>
          <div>
            <button className="rs-request-allow" onClick={() => window.dispatchEvent(new Event("atlas:open-site-access"))}>
              {t("前往账号与网站")}<ArrowRight size={14} />
            </button>
          </div>
        </section>
      )}
      {r.theme_redraw && <small className="theme-redraw-status">{t(r.theme_redraw==="ready"?"已收到重绘图片":"本次未收到重绘图片，保留原图方案。")}</small>}
      {r.theme_preview_error && <small className="theme-redraw-status">{t("未能生成预览，请检查主题配置和图片来源。")}</small>}
      {r.theme_proposal && <ThemeProposal key={r.theme_proposal.id} design={r.theme_proposal} sampled={r.sampled_theme} />}
      {requests.length > 1 ? (
        <details className="cx-source-requests">
          <summary>
            <Paperclip size={12} aria-hidden="true" />
            {t("待附原件")} · {requests.length}
            <ChevronRight size={12} aria-hidden="true" />
          </summary>
          {requests}
        </details>
      ) : (
        requests
      )}
      {pendingApprovals.map((e) => (
          <LocationRequest key={e.id} {...e} request={e.request || {}}
            method={e.method || "item/commandExecution/requestApproval"} done={refresh} fail={fail} />
        ))}
      {!!pendingApprovals.length && (
        <small className="cx-muted">{t("直接发消息可先搁置这项请求，不会自动授权。")}</small>
      )}
      {r.error && <ErrorLine text={r.error} />}
      {latest && r.can_continue && (
        <button
          className="cx-continue"
          disabled={!onContinue}
          onClick={onContinue}
        >
          {t("从已保存的进度继续")}
        </button>
      )}
      {r.retry_job && (
        <button
          className="cx-text"
          onClick={() =>
            api("jobs/" + r.retry_job + "/retry", "POST")
              .then(refresh)
              .catch((e) => fail(e.message))
          }
        >
          {t("重试此轮")}
        </button>
      )}
      {r.status === "cancelled" && (
        <small className="cx-muted">{t("已停止")}</small>
      )}
      {Array.from(destinations.values(), item => (
        <button key={item.id} type="button" className="cx-access-source cx-open-result"
          title={item.title} onClick={() => open(item, item.location)}>
          <FolderOpen size={14} aria-hidden="true" />
          <span>{t("打开资料")} · {item.title}</span>
        </button>
      ))}
      <TurnDetails
        run={r}
        url={url}
        running={running}
        open={open}
        refresh={refresh}
        fail={fail}
      >
        {r.answer && (
          <div className="cx-answer-actions">
            <IconButton label={t("管理访问权限")} onClick={openFileAccess}><ShieldCheck size={13}/></IconButton>
            {getScreen().exploration?.note && <IconButton
              label={t("插入当前笔记")}
              onMouseDown={e=>e.preventDefault()}
              onClick={() => {
                const { project, note } = getScreen().exploration;
                const selection=window.getSelection();
                const node=selection?.anchorNode?.parentElement?.closest('[data-quote-role="assistant"]');
                const answer = selection?.rangeCount && !selection.isCollapsed &&
                  node?.getAttribute("data-quote-id") === r.id && node.contains(selection.focusNode) &&
                  (selectedMathText(selection.getRangeAt(0)) ?? selection.toString()).trim() || r.answer;
                const event = new CustomEvent("atlas-exploration-insert", {
                  cancelable: true, detail: { project, note, answer, id: r.id }
                });
                if (window.dispatchEvent(event)) fail(t("请先打开一篇笔记"));
              }}
            ><FileText size={13}/></IconButton>}
            <IconButton
              label={t("复制回答")}
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(r.answer);
                  CopyOK(true);
                  setTimeout(() => CopyOK(false), 1700);
                } catch (e) {
                  fail(e.message);
                }
              }}
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
            </IconButton>
            <span translate="no" title={r.model || r.connection_label}>
              {r.model_label || r.model || r.cost?.model || r.connection_label || r.backend}
            </span>
          </div>
        )}
      </TurnDetails>
    </article>
  );
}
export function Assistant(props: any) {
  const library = useDesk().library;
  const { workspace, libraryId } = props,
    url = "chat/" + workspace + "/conversations";
  const [session, S] = useState<Row | null>(null),
    [remoteRevision, refreshHistory] = useState(0),
    [workOver, setWorkOver] = useState(false),
    [history, H] = useState(false),
    [error, E] = useState(""),
    [pending, P] = useState(false);
  const connections = useConnections(workspace);
  const [switching, switchBusy] = useState(false);
  const epoch = useRef(0),
    channel = useRef<BroadcastChannel | null>(null),
    seen = useRef(new WeakSet<object>());
  async function select(id?: string, initial = false) {
    const sequence = ++epoch.current;
    P(true);
    E("");
    try {
      const current = initial && !id
        ? await (props.read ?? api)("chat/" + workspace + "/active-conversation")
        : null;
      if (sequence !== epoch.current) return;
      const x = current ?? (id
        ? await api(url + "/" + id, "PATCH", { select: true })
        : await api(url, "POST", initial ? { initial: true } : {}));
      if (sequence === epoch.current) {
        if (!initial) props.setSelection({});
        S(x);
        H(false);
      }
    } catch (e) {
      if (sequence === epoch.current) E(e.message);
    } finally {
      if (sequence === epoch.current) P(false);
    }
  }
  function deleted(id: string) {
    forgetDraft("atlas-chat:" + libraryId + ":" + id);
    if (id === session?.id) {
      S(null);
      props.setSelection({});
      select(undefined, true);
    }
  }
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const peer = new BroadcastChannel("atlas-chat-history:" + libraryId + ":" + workspace);
    channel.current = peer;
    peer.onmessage = ({ data }) => {
      if (typeof data?.deleted !== "string") return;
      deleted(data.deleted);
      refreshHistory((v) => v + 1);
    };
    return () => {
      peer.close();
      channel.current = null;
    };
  }, [workspace, libraryId, session?.id]);
  useEffect(() => {
    select(undefined, true);
    return () => {
      epoch.current++;
    };
  }, [url, libraryId]);
  useEffect(() => {
    const controller = new AbortController();
    let cursor: number | null = null;
    async function watch() {
      try {
        const query = cursor === null ? "checkpoint=true" : "after=" + cursor;
        const x = await api("chat/" + workspace + "/updates?" + query, "GET", undefined, controller.signal);
        if (!controller.signal.aborted && cursor !== null && (x.cursor > cursor || x.through < cursor)) props.refresh();
        cursor = x.through ?? x.cursor;
      } catch {} // A failed read does not advance the cursor.
    }
    const stop = visiblePoll(watch, 2400, { immediate: true });
    return () => {
      stop();
      controller.abort();
    };
  }, [workspace, libraryId]);
  return (
    <aside
      className="assistant codex-panel"
      data-workspace={workspace}
      data-work-drop={workOver || undefined}
      onDragOver={(e) => {
        if (!hasWorkDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setWorkOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null))
          setWorkOver(false);
      }}
      onDrop={(e) => {
        if (!hasWorkDrag(e.dataTransfer)) return;
        e.preventDefault();
        setWorkOver(false);
        const items = readWorkDrag(e.dataTransfer, library);
        if (!items) return;
        H(false);
        props.setSelection({
          libraryWorks: items.works,
          sourceNode: items.source.node,
        });
      }}
      aria-label={L(workspace) + " AI"}
    >
      <header className="cx-header">
        <span className="cx-brand">
          <AiMark />
        </span>
        <label className="cx-connection"><select translate="no" aria-label={t("对话连接")} value={connections.data.selected}
          disabled={!connections.available.length || switching} onChange={async e=>{
            const id=e.target.value;switchBusy(true);
            try {await api("chat/connections/module/"+workspace,"PUT",{connection:id});connections.setData(v=>({...v,selected:id}));notifyConnections();}
            catch(e) {E(e.message);} finally {switchBusy(false);}
          }}>
          {!connections.data.selected && <option disabled value="">{t(connections.available.length ? "选择连接" : "暂无连接")}</option>}
          {connections.available.map(c=><option key={c.id} value={c.id}>{c.label}</option>)}</select></label>
        <IconButton label={t("AI 文件权限")} onClick={openFileAccess}>
          <ShieldCheck size={16} />
        </IconButton>
        <IconButton
          label={t("新建对话")}
          disabled={pending}
          onClick={() => select()}
        >
          <SquarePen size={16} />
        </IconButton>
        <IconButton
          label={t("对话历史")}
          aria-pressed={history}
          onClick={() => H(!history)}
        >
          <History size={16} />
        </IconButton>
      </header>
      <ErrorLine text={error || connections.error} />
      {history && (
        <HistoryView
          workspace={workspace}
          remoteRevision={remoteRevision}
          active={session?.id}
          back={() => H(false)}
          choose={select}
          onDeleted={(id: string) => {
            channel.current?.postMessage({ deleted: id });
            deleted(id);
          }}
          notify={(id, p) => {
            if (id === session?.id) {
              if (p.archived) select(undefined, true);
              else if (p.title) S({ ...session, title: p.title });
            }
          }}
        />
      )}
      {session && (
        <div
          className="cx-session"
          inert={pending || undefined}
          aria-busy={pending}
          hidden={history}
          data-reader-asset={props.context?.reader?.asset_id}
          data-reader-version={props.context?.reader?.version_id}
        >
          <Session
            key={session.id}
            {...props}
            connection={connections.available.find(c=>c.id===connections.data.selected)}
            switching={switching || !connections.available.length}
            session={session}
            seen={seen.current}
            sessionUrl={url + "/" + session.id}
            onDeleted={deleted}
            titleChanged={(v: string) => S((s) => s && { ...s, title: v, untitled: false })}
          />
        </div>
      )}
    </aside>
  );
}
function Session({
  session, connection, switching,
  workspace,
  sessionUrl,
  onDeleted,
  libraryId,
  root,
  obj,
  selection,
  setSelection,
  seen,
  context,
  open,
  refresh,
  rev,
  titleChanged,
}: any) {
  const key = "atlas-chat:" + libraryId + ":" + session.id;
  const clipPreviewId = React.useId();
  const [clipWindow, setClipWindow] = useState<{ index: number; trigger: HTMLElement; anchor: ReturnType<typeof atButton> } | null>(null);
  const group = connection?.id || "";
  const usageUrl = "chat/usage?connection=" + encodeURIComponent(group || "codex");
  const latestUsageUrl = useRef(usageUrl);
  latestUsageUrl.current = usageUrl;
  const [reportedUsage, usageError, setUsage] = useLoad(
    () => api(usageUrl),
    [sessionUrl, rev, usageUrl],
    {},
  );
  const usage = reportedUsage.connection && reportedUsage.connection !== group ? {} : reportedUsage;
  const [syncing, Syncing] = useState(false);
  const [draft, D] = useState<ChatDraft>(() => draftEntry(key, session).value),
    current = useRef(draft);
  const [history, T] = useState<Row[] | null>(null),
    [error, E] = useState(""),
    [sending, Sending] = useState(false),
    [cycle, Tick] = useState(0),
    [menu, M] = useState(""),
    [uploading, U] = useState(false),
    [stuck, Stick] = useState(true),
    [sharedFiles, Files] = useState<Row[]>([]),
    [choices, Choices] = useState<Row[]>([]),
    [query, Query] = useState(""),
    [matches, Matches] = useState<Row[]>([]),
    [dir, Dir] = useState(".");
  const textRef = useRef<HTMLTextAreaElement>(null),
    picker = useRef<HTMLInputElement>(null),
    themePicker = useRef<HTMLInputElement>(null),
    toolbar = useRef<HTMLDivElement>(null),
    bodyRef = useRef<HTMLDivElement>(null),
    mounted = useRef(true),
    activitySeen = useRef(new Set<string>()),
    steerKey = useRef({ signature: "", id: "" }),
    sendLock = useRef(false),
    waitingEnter = useRef<{ draft: ChatDraft; group: string } | null>(null);
  const turns = history || [];
  const report = (err: string) => {
    if (mounted.current) E(err);
  };
  function save(p: Partial<ChatDraft>) {
    const next = { ...current.current, ...p };
    current.current = next;
    D(next);
    saveDraft(key, sessionUrl, next, report);
  }
  function attachOriginals(items: Row[]) {
    const byId = new Map(
      (current.current.originals || []).map((item) => [item.asset_id, item]),
    );
    for (const a of items) byId.set(a.asset_id, a);
    save({ originals: [...byId.values()] });
    textRef.current?.focus({preventScroll:true});
  }
  async function chooseWorks(ids: string[], node?: string) {
    try {
      const ready: Row[] = [],
        options: Row[] = [],
        metadata: string[] = [];
      for (const work of ids) {
        const r = await api("literature/resolve", "POST", { work, node });
        const asSource = (a: Row) => ({
          asset_id: a.id,
          work_id: work,
          version_id: a.version,
          name: a.filename,
          sha256: a.sha,
        });
        if (r.asset) ready.push(asSource(r.asset));
        else if (r.status === "choose")
          options.push(...r.choices.filter((a) => a.readable).map(asSource));
        else metadata.push(work);
      }
      if (!mounted.current) return;
      if (ready.length) attachOriginals(ready);
      if (metadata.length) {
        save({
          pins: [...new Set([...(current.current.pins || []), ...metadata])],
        });
        report(t("所选条目缺少可读原件，已附上书目信息"));
      }
      if (options.length) {
        Choices((current) => [
          ...new Map(
            [...current, ...options].map((a) => [a.asset_id, a]),
          ).values(),
        ]);
        M("variants");
      } else M((current) => (current === "library" ? "" : current));
    } catch (e) {
      report(e.message);
    }
  }
  useEffect(() => {
    if (menu !== "library") return;
    let live = true;
    const timer = setTimeout(
      () =>
        api("literature/query", "POST", { q: query, limit: 30 })
          .then((x) => {
            if (live) Matches(x.items);
          })
          .catch((e) => live && report(e.message)),
      120,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [menu, query]);
  useEffect(() => {
    mounted.current = true;
    const release = retainDraft(key);
    if (draftEntry(key, session).dirty) flushDraft(key, sessionUrl, report);
    return () => {
      mounted.current = false;
      void Promise.resolve(flushDraft(key, sessionUrl, report)).finally(release);
    };
  }, [key, sessionUrl]);
  const contextRef = () => ({
    obj: obj ? { id: obj.id, title: obj.title } : null,
    scope: root?.id || "",
    context: context ? { ...context } : null,
  });
  function saveClips(clips: Row[]) {
    setClipWindow(null);
    save({ clips, clip: undefined, selection: undefined });
  }
  function addClip(item: Row) {
    // A live highlight follows the pointer. Explicit attachments stay in
    // order until removed, even if the user changes the active file.
    const pinned = draftClips(current.current).filter(c => c.consent);
    saveClips([...pinned, { ...item, origin: { ...contextRef(), ...item.origin } }]);
  }
  useEffect(() => {
    if (noSelection(selection) || seen.has(selection)) return;
    seen.add(selection);
    if ((workspace === "writing" && selection.writingPrompt) || (workspace==="learning" && selection.explorePrompt)) {
      save({text: [current.current.text, selection.text].filter(Boolean).join("\n")});
      setSelection({});
      textRef.current?.focus({preventScroll:true});
      return;
    }
    if (selection.clearLocator) {
      const clips = draftClips(current.current);
      const kept = clips.filter(c => c.consent || c.locator?.asset_id !== selection.clearLocator);
      if (kept.length !== clips.length) saveClips(kept);
      setSelection({});
      return;
    }
    if (selection.originals?.length) {
      attachOriginals(selection.originals);
      setSelection({});
      return;
    }
    if (selection.projectPaths?.length) {
      const files = selection.projectPaths.map((name: string) => "@current/" + root?.id + "/" + name);
      save({ files: [...new Set([...(current.current.files || []), ...files])] });
      if (selection.libraryWorks?.length) chooseWorks(selection.libraryWorks, selection.sourceNode);
      if (selection.text) addClip({ ...selection, consent: true });
      setSelection({});
      textRef.current?.focus({ preventScroll: true });
      return;
    }
    if (selection.libraryWorks?.length) {
      if (selection.text) addClip({ ...selection, consent: true });
      chooseWorks(selection.libraryWorks, selection.sourceNode);
      setSelection({});
      return;
    }
    if (selection.batch?.length) {
      save({ pins: [...new Set([...(current.current.pins || []), ...selection.batch])] });
      textRef.current?.focus();
      return;
    }
    addClip(selection);
    if (selection.consent) textRef.current?.focus({ preventScroll: true });
  }, [selection]);
  useEffect(() => {
    let alive = true;
    let timer: any;
    let live = "", lastLive = "", revision = "-";
    const controller = new AbortController();
    const history = () => api(sessionUrl + "/turns?sync=" + revision, "GET", undefined, controller.signal,
      headers => { revision = headers.get("X-Atlas-History") || "-"; });
    function applyRows(rs: Row[]) {
      if (live) {
        const signature = JSON.stringify(rs);
        if (lastLive !== signature) {
          lastLive = signature;
          const row = rs[0];
          T((old) => old?.map((r) => r.id === row.id ? row : r) || old);
        }
      } else {
        lastLive = "";
        T(rs);
      }
      for (const r of rs) {
        const finished = "finished:" + r.id;
        if (r.id === lastSent.current && !busy(r.status) && !activitySeen.current.has(finished)) {
          activitySeen.current.add(finished);
          refresh();
        }
      }
    }
    let feed: EventSource | undefined;
    let retryAfter = 0;
    function follow(id: string) {
      const stream = new EventSource("/api/v1/" + sessionUrl + "/turns/" + encodeURIComponent(id) + "/stream");
      feed = stream;
      const finish = (done: boolean) => {
        stream.close();
        if (!alive || feed !== stream) return;
        feed = undefined;
        lastLive = "";
        if (done) {
          live = "";
          revision = "-";
        } else {
          // Reconcile from the committed turn on disconnect. Never replay the model request.
          retryAfter = Date.now() + 5000;
        }
        timer = setTimeout(load, done ? 0 : 150);
      };
      stream.onmessage = (event) => {
        if (!alive || feed !== stream) return;
        let packet: Row;
        try { packet = JSON.parse(event.data); }
        catch { finish(false); return; }
        if (packet.done) finish(true);
        else if (packet.turn?.id === id) applyRows([packet.turn]);
        else if (typeof packet.append === "string") {
          lastLive = "";
          const stamp = Date.now() / 1000;
          T(old => old?.map(r => r.id === id && busy(r.status)
            ? { ...r, stream: (r.stream || "") + packet.append, signal_at: stamp, phase_since: stamp } : r) || old);
        }
      };
      stream.onerror = () => finish(false);
    }
    // Pause only the idle history check. Never interrupt a running turn or its stream.
    let stopIdle: (() => void) | undefined;
    function waitForHistory() {
      stopIdle = visiblePoll(() => {
        stopIdle?.();
        stopIdle = undefined;
        return load();
      }, 4500);
    }
    async function load() {
      try {
        let rs = live ? await api(sessionUrl + "/turns?live=" + encodeURIComponent(live), "GET", undefined, controller.signal) : await history();
        if (!alive) return;
        if (rs.unchanged) {
          waitForHistory();
          return;
        }
        if (live && !rs.length) {
          live = "";
          revision = "-";
          rs = await history();
          if (!alive) return;
        }
        applyRows(rs);
        const running = rs.filter((r) => busy(r.status));
        live = running.length === 1 ? running[0].id : "";
        if (live && typeof EventSource !== "undefined" && Date.now() >= retryAfter) follow(live);
        else if (running.length) timer = setTimeout(load, 300);
        else waitForHistory();
      } catch (e) {
        if (alive) {
          if (e.status === 404) {
            onDeleted(session.id);
            return;
          }
          report(e.message);
          timer = setTimeout(load, 3500);
        }
      }
    }
    load();
    return () => {
      alive = false;
      clearTimeout(timer);
      stopIdle?.();
      feed?.close();
      controller.abort();
    };
  }, [sessionUrl, cycle, rev]);
  const lastSent = useRef(""),
    active = turns.find((r) => busy(r.status));
  const baseScreen = context?.screen || {scope: root?.id, object: obj?.id};
  const runtime = useScreenRuntime(workspace === "research" ? baseScreen.scope : undefined, baseScreen.file);
  const sharing = useSharing(workspace);
  const editor = useLiveEditor(workspace, baseScreen);
  const permissions = usePermissionScreen(workspace);
  const screen = {...baseScreen, ...(runtime && {runtime}), ...editor, ai_permissions:permissions};
  // Drafts can contain an entire notebook. Serialize for a live turn only.
  const watching = active?.screen_client === screenClient && workspace !== "learning";
  const screenKey = React.useMemo(
    () => watching ? JSON.stringify(screen) : "",
    [watching, baseScreen, runtime, editor, permissions],
  );
  const publishedScreen = useRef("");
  useEffect(() => {
    if (!active || !watching) {
      publishedScreen.current = "";
      return;
    }
    const key = active.id + screenKey;
    if (publishedScreen.current === key) return;
    let alive = true;
    const update = {client: screenClient, seq: nextScreenSequence(), screen};
    let timer = window.setTimeout(publish, 150);
    async function publish() {
      try {
        const res = await api(sessionUrl + "/turns/" + active.id + "/screen", "PUT", update);
        if (alive && res.updated) publishedScreen.current = key;
      } catch {
        if (alive) timer = window.setTimeout(publish, 1200);
      }
    }
    return () => { alive = false; window.clearTimeout(timer); };
  }, [active?.id, active?.screen_client, screenKey, sessionUrl]);
  const catalog = useModelCatalog(connection?.id || "", workspace);
  const { items: models, default: modelDefault, effort: effortDefault, loading: modelLoading, error: modelError } = catalog;
  const apiBackend = group !== "codex";
  const cloud = ["openai","responses","google","anthropic"].includes(connection?.protocol);
  const recent = turns[turns.length - 1];
  useEffect(() => {
    // A model-specific validation error can replace stale controls in the local catalog.
    if (recent?.error?.includes("模型拒绝了所选思考深度")) notifyConnections();
  }, [recent?.id, recent?.error]);
  const sameGroup = (draft.connection || draft.backend || "codex") === group;
  const requestedModel = sameGroup ? draft.model : "";
  const chosen = models.find(m => m.id === (requestedModel || modelDefault));
  const modelChoice = chosen?.id || "";
  const depth = sameGroup ? draft.effort || "" : "";
  const effortChoice = chosen?.efforts.includes(depth) ? depth : "";
  const route = {connection: group, model: modelChoice, effort: effortChoice};
  useEffect(() => {
    if (connection && !apiBackend && !session.archived)
      api(sessionUrl + "/prepare", "POST", {}).catch(() => {});
  }, [sessionUrl, session.archived, group, !!connection]);
  const textOnlyCli = active?.backend === "cli";
  const redrawAdded = !!draft.themeRedraw;
  async function syncUsage(native: boolean) {
    if (syncing) return;
    Syncing(true);
    try {
      const result = await api(
        native ? usageUrl + "&refresh=true" : usageUrl,
      );
      if (mounted.current && latestUsageUrl.current === usageUrl) setUsage(result);
    } catch (e) {
      report(e.message);
    } finally {
      if (mounted.current) Syncing(false);
    }
  }
  useLayoutEffect(() => {
    const el = bodyRef.current;
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed && el?.contains(selection.anchorNode)) return;
    if (stuck && el && !el.querySelector(".cx-run-toggle[aria-expanded=true]"))
      el.scrollTop = el.scrollHeight;
  }, [history]);
  useLayoutEffect(() => {
    const area = textRef.current;
    if (area) {
      area.style.height = "auto";
      area.style.height = Math.min(180, Math.max(54, area.scrollHeight)) + "px";
    }
  }, [draft.text]);
  useEffect(() => {
    if (!menu) return;
    const outside = (e: Event) => {
      const target = e.target as HTMLElement;
      if (!toolbar.current?.contains(target) || !target.closest(".cx-menu, .cx-tools button[aria-expanded], .cx-local")) M("");
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [menu]);
  function chooseSetting(which: "model" | "effort") {
    if (menu === which) {
      M("");
      return;
    }
    M(which);
    if (!modelLoading) void catalog.open();
  }
  function pickModel(model: string) {
    const capability = models.find((m) => m.id === (model || modelDefault));
    const effort = effortChoice;
    save({ connection:group, model, effort: !capability || capability.efforts.includes(effort) ? effort : "" });
    M("");
    textRef.current?.focus({ preventScroll: true });
  }
  async function upload(files: FileList | File[], design = false) {
    const list = Array.from(files || []);
    if (!list.length) return;
    let uploaded = false;
    U(true);
    E("");
    try {
      for (const [index, f] of list.entries()) {
        if (f.size > 48 * 1024 * 1024) throw Error(t("单个附件最多 48 MiB"));
        const colors = workspace === "learning" ? await imagePalette(f) : [];
        if (design && !colors.length) throw Error(t("无法提取颜色，请选择可读取的图片。"));
        const encoded = await new Promise<string>((ok, no) => {
          const reader = new FileReader();
          reader.onload = () => ok(String(reader.result).split(",")[1]);
          reader.onerror = () => no(Error(t("读取附件失败")));
          reader.readAsDataURL(f);
        });
        const x = await api("chat/" + workspace + "/files", "POST", {
          name: f.name,
          scope_id: root?.id || "",
          base64: encoded,
        });
        if (workspace === "learning" && x.path) uploaded = true;
        if (mounted.current)
          save({
            files: [...new Set([...(current.current.files || []), x.name])],
            ...(colors.length && { themeSamples: {...current.current.themeSamples, [x.name]: colors} }),
            ...(design && index===list.length-1 && {themePicker: true, text: [current.current.text?.trim(), t(list.length>1?"请用这些图片为 Atlas 设计一套阅读主题。组合不同图片中的元素，为文献、研究、写作和探索分别搭配布局、配色和图标。":"请用这张图为 Atlas 设计一套适合阅读的主题。保留原图，按人物位置调整布局、透明度和图标风格。"),t("请为白天、黑夜和护眼分别设计构图、文件图案、栏目纹饰和对话样式，让欢迎面板避开画面主体。")].filter(Boolean).join("\n")}),
          });
      }
    } catch (e) {
      report(e.message);
    } finally {
      if (uploaded) window.dispatchEvent(new CustomEvent("atlas-explore-upload", {detail: root?.id}));
      if (mounted.current) U(false);
      if (picker.current) picker.current.value = "";
      if (themePicker.current) themePicker.current.value = "";
      if (design && mounted.current) textRef.current?.focus();
    }
  }
  async function browse(path = ".") {
    try {
      const x = await api(
        "chat/" +
          workspace +
          "/workspace-files?path=" +
          encodeURIComponent(path),
      );
      Files(x.items);
      Dir(path);
      M("files");
    } catch (e) {
      report(e.message);
    }
  }
  function currentScreen(capture: boolean) {
    return {...baseScreen, ...(runtime && {runtime}), ...editorScreen(workspace,baseScreen),
      ai_permissions:permissionScreen(workspace),
      ...(workspace==="learning" && {exploration:(window as any).__atlasExploration?.()||baseScreen.exploration}),
      desktop_png: sharing && capture ? sharedFrame(workspace) : undefined};
  }
  async function followUp(r: Row, action: "reply" | "continue", payload: Row) {
    if (sendLock.current) throw new Error(t("正在提交…"));
    sendLock.current = true;
    Sending(true);
    try {
      const sent = await api(sessionUrl + "/turns/" + r.id + "/" + action, "POST", {...payload, route});
      lastSent.current = sent.id;
      if (mounted.current) Stick(true);
    } finally {
      sendLock.current = false;
      if (mounted.current) {
        Sending(false);
        Tick((x) => x + 1);
      }
    }
  }
  async function reply(r: Row, answers: string[]) {
    const {obj, scope, context} = contextRef();
    await followUp(r, "reply", {
      id: r.question.id, answers,
      ...(!busy(r.status) && {context: {
        scope_id: scope, current_object_id: obj?.id, reader: context?.reader,
        selected_ids: context?.selected_ids, screen: currentScreen(true),
        screen_client: screenClient, screen_seq: nextScreenSequence(),
      }}),
    });
  }
  async function send() {
    const d = current.current,
      attached = !!(
        d.originals?.length ||
        d.files?.length ||
        d.full ||
        draftClips(d).length ||
        d.pins?.length
      ),
      prompt =
        d.text?.trim() ||
        (d.quotes?.length ? t(active ? "请在本轮参考引用的内容。" : "请解释引用的内容。") : "") ||
        (attached
          ? t(active ? "请在当前任务中使用这些附件。" : "请读取所附资料。")
          : "");
    if (!prompt || (!active && (!connection || !chosen || switching)) || sendLock.current || uploading) return;
    sendLock.current = true;
    Sending(true);
    E("");
    M("");
    try {
      // Include edits made just before attaching an Explore note, even during
      // the debounced autosave interval. Normal chat still accepts live drafts.
      if (workspace !== "learning" || d.files?.some(f => f.startsWith("@current/")))
        await (window as any).__atlasSave?.(workspace === "research" ? "chat" : undefined);
      const clips = draftClips(d);
      const clip = clips.at(-1),
        origin = { ...(clip?.origin || d.full || contextRef()) };
      if (
        clip?.locator?.asset_id &&
        !clip.origin &&
        workspace === "literature"
      ) {
        const a = await api("assets/" + clip.locator.asset_id);
        origin.obj = { id: a.work };
        origin.context = {
          reader: {
            asset_id: a.id,
            version_id: a.version,
            location: { page: clip.locator.pdf_page_index || 0 },
          },
        };
      }
      const anchors = new Set<string>();
      const visuals: Row[] = [];
      const excerpts: string[] = [];
      for (const part of clips) {
        const ids = part.anchors?.length ? part.anchors :
          part.locator ? [(await api("anchors", "POST", part.locator)).id] : [];
        for (const id of ids) anchors.add(id);
        const text = part.text || (part.locator ? t("所选图像区域") : "");
        const page = part.locator?.pdf_page_index;
        const source = part.origin?.context?.reader?.filename || part.origin?.obj?.title;
        const prefix = clips.length > 1 && part.locator && source
          ? source + (page != null ? " · Page " + (page + 1) : "") + "\n" : "";
        excerpts.push(prefix + text);
        if (part.image) visuals.push(part.projectPdf
          ? {project_pdf: {...part.projectPdf, owner: part.origin?.scope || origin.scope}, png: part.image}
          : {anchor: ids[0], png: part.image});
      }
      const input = {
        ...(origin.context || {}),
        screen: currentScreen(prompt.trim() !== "/compact"),
        screen_client: screenClient, screen_seq: nextScreenSequence(),
        workspace,
        scope_id: origin.scope || "",
        module_chat: true,
        conversation_id: session.id,
        prompt,
        ...(d.quotes?.length && { message_quotes: d.quotes }),
        backend: group === "codex" ? "codex" : cloud ? "api" : group === "ollama" ? "ollama" : "cli",
        ...route,
        current_object_id: origin.obj?.id,
        selection: excerpts.join("\n\n"),
        selection_consent: !!clip,
        multiple_clips: clips.length > 1,
        anchor_ids: [...anchors],
        visual: visuals.length > 1 ? visuals : visuals[0],
        resource_ids: d.pins || [],
        workspace_files: d.files || [],
        ...(workspace === "learning" && d.themeSamples && {
          theme_action: d.themeRedraw && !apiBackend ? "redraw" : d.themePicker ? "design" : undefined,
          theme_samples: Object.fromEntries((d.files || []).filter(f => d.themeSamples[f]).map(f => [f,d.themeSamples[f]]))
        }),
        library_attachments: d.originals || [],
        attach_current: !!d.full && d.full.obj?.id === origin.obj?.id,
        external_sources: ["arxiv", "inspire", "crossref"],
      };
      let run: Row | undefined;
      if (active) {
        const { model, effort, ...steerInput } = input;
        const signature = JSON.stringify([active.id, steerInput]);
        if (steerKey.current.signature !== signature)
          steerKey.current = { signature, id: crypto.randomUUID() };
        await api(sessionUrl + "/turns/" + active.id + "/steer", "POST", {
          ...steerInput,
          message_id: steerKey.current.id,
        });
        steerKey.current = { signature: "", id: "" };
      } else {
        run = await api("agent-runs", "POST", input);
        publishedScreen.current = run.id + JSON.stringify({...baseScreen, ...(runtime && {runtime}), ...editor});
        lastSent.current = run.id;
      }
      if (!mounted.current) return;
      if (session.untitled) titleChanged(prompt.slice(0, 40));
      setClipWindow(null);
      const remainingQuotes = (current.current.quotes || []).filter(q => !d.quotes?.includes(q));
      save({
        quotes: remainingQuotes,
        ...(current.current.text === d.text && { text: "" }),
        clips: draftClips(current.current).filter(item => !clips.includes(item)),
        clip: undefined,
        selection: undefined,
        files: (current.current.files || []).filter(f => !d.files?.includes(f)),
        ...(current.current.themeSamples === d.themeSamples && {
          themeSamples: undefined, themeRedraw: undefined, themePicker: undefined,
        }),
        originals: (current.current.originals || []).filter(o => !d.originals?.includes(o)),
        pins: (current.current.pins || []).filter(id => !d.pins?.includes(id)),
        ...(current.current.full === d.full && { full: undefined }),
      });
      setSelection({});
      if (run)
        T((rs) => [
          ...(rs || []),
          {
            id: run.id,
            prompt,
            message_quotes: d.quotes,
            backend: input.backend,
            connection_label: connection?.label,
            model: modelChoice, model_label: chosen?.label,
            originals: d.originals || [],
            snapshot: {},
            status: "queued",
            activity: [],
            changes: [],
          },
        ]);
      Stick(true);
      Tick((x) => x + 1);
    } catch (e) {
      report(e.message);
      Tick((x) => x + 1);
    } finally {
      sendLock.current = false;
      if (mounted.current) Sending(false);
    }
  }
  async function recover(keep: boolean) {
    try {
      const v = await resolveDraft(key, sessionUrl, keep);
      if (v && mounted.current) {
        current.current = v;
        D(v);
        E("");
      }
    } catch (e) {
      report(e.message);
    }
  }
  const doc = context?.reader?.comparison
    ? t("比较") +
      " · " +
      (context.reader.filenames || context.reader.assets).join(" / ")
    : context?.reader?.filename || obj?.title;
  const clips = draftClips(draft);
  const previewIndex = clipWindow?.index ?? -1;
  const preview = clips[previewIndex];
  const clip = clips.at(-1);
  const currentOriginals: Row[] = (context?.reader?.originals || []).filter(
    (a) => !draft.originals?.some((f) => f.asset_id === a.asset_id),
  );
  const canSend = !!(
    draft.text?.trim() ||
    draft.quotes?.length ||
    draft.originals?.length ||
    draft.files?.length ||
    draft.full ||
    clip ||
    draft.pins?.length
  );
  // Restored drafts can be editable one frame before their model list arrives.
  // Only honor a keystroke for that exact draft, connection and focused input.
  useEffect(() => {
    const queued = waitingEnter.current;
    if (!queued) return;
    if (queued.draft !== current.current || queued.group !== group ||
        switching || active || sending || uploading || modelError ||
        document.activeElement !== textRef.current) {
      waitingEnter.current = null;
    } else if (!modelLoading) {
      waitingEnter.current = null;
      if (chosen) void send();
    }
  }, [draft, group, switching, active, sending, uploading, modelLoading, modelError, chosen]);
  const depthLabel = (value: string) => effortLabel(value, chosen);
  const defaultDepth = chosen?.efforts.includes(effortDefault) ? effortDefault : chosen?.effort;
  return (
    <>
      <div
        className="cx-body"
        onCopy={copyChatMath}
        aria-busy={history === null}
        ref={bodyRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          Stick(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
        }}
      >
        {turns.length ? (
          <>
            {session.title !== turns[0]?.prompt.slice(0, 40) &&
              !session.untitled && (
                <div className="cx-thread-title">{session.title}</div>
              )}
            {turns.map((r) => (
              <Turn
                key={r.id}
                r={r}
                latest={!session.archived && r === turns.at(-1)}
                question={!session.archived && r === turns.at(-1) ? r.question : null}
                onReply={(answers: string[]) => reply(r, answers)}
                replyDisabled={sending || (!active && (!chosen || switching))}
                onContinue={r.can_continue && !sending && !active && !switching && connection && chosen
                  ? () => followUp(r, "continue", {screen, screen_client: screenClient}).catch(e => report(e.message))
                  : undefined}
                getScreen={() => screen}
                url={sessionUrl}
                open={open}
                refresh={() => {
                  Tick((x) => x + 1);
                  refresh();
                }}
                fail={report}
                attach={attachOriginals}
                restore={(m) => {
                  save({
                    quotes: mergeQuotes(current.current.quotes || [], m.message_quotes || []),
                    text: [current.current.text, m.prompt]
                      .filter(Boolean)
                      .join("\n"),
                    files: [
                      ...new Set([
                        ...(current.current.files || []),
                        ...(m.files as string[]),
                      ]),
                    ],
                  });
                  attachOriginals(m.originals || []);
                }}
              />
            ))}
          </>
        ) : history !== null && (
          <div className="cx-empty">
            <span className="cx-glyph" aria-hidden="true">
              <Terminal size={27} strokeWidth={1.8} />
            </span>
            <h3>{t("开始新对话")}</h3>
            <span>{t("{name}工作区").replace("{name}", L(workspace))}</span>
          </div>
        )}
      </div>
      {!session.archived && <AddSelectionToChat transcript={bodyRef} add={quotes => {
        save({quotes: mergeQuotes(current.current.quotes || [], quotes)});
        textRef.current?.focus({preventScroll: true});
      }} />}
      {!stuck && turns.length > 0 && (
        <button
          className="cx-bottom"
          title={t("跳到最新消息")}
          aria-label={t("跳到最新消息")}
          onClick={() => {
            Stick(true);
            const e = bodyRef.current;
            if (e) e.scrollTop = e.scrollHeight;
          }}
        >
          <ArrowDown size={14} />
        </button>
      )}
      <div className="cx-composer-area" ref={toolbar} onKeyDown={e => {
        if (!menu || e.defaultPrevented || e.nativeEvent.isComposing) return;
        const panel = e.currentTarget.querySelector<HTMLElement>(".cx-menu");
        const trigger = e.currentTarget.querySelector<HTMLButtonElement>('.cx-tools [aria-expanded=true], .cx-local[aria-expanded=true]');
        if (!panel || !(panel.contains(e.target as Node) || trigger?.contains(e.target as Node))) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          M("");
          (trigger || textRef.current)?.focus({ preventScroll: true });
        } else moveInMenu(panel, e.nativeEvent);
      }}>
        {workspace==="learning" && baseScreen.exploration?.label && <div className="ex-context" title={baseScreen.exploration.label}>
          {baseScreen.exploration.label}
        </div>}
        {sharing && <button type="button" className="cx-stop-share" onClick={stopSharing}>
          {t("发送时附带屏幕截图 · 停止共享")}
        </button>}
        {preview && (
          <ClipPreview
            key={previewIndex}
            anchor={clipWindow.anchor}
            id={clipPreviewId}
            clip={preview}
            close={() => {
              setClipWindow(null);
              clipWindow.trigger.focus({preventScroll:true});
            }}
          />
        )}
        <ErrorLine text={error} />
        {error.includes("另一窗口") && (
          <div className="cx-recover">
            <button onClick={() => recover(true)}>{t("保留本窗口草稿")}</button>
            <button onClick={() => recover(false)}>
              {t("载入已保存版本")}
            </button>
          </div>
        )}
        <div
          className="cx-composer"
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          }}
          onDrop={(e) => {
            if (!hasWorkDrag(e.dataTransfer) && e.dataTransfer.files.length) {
              e.preventDefault();
              upload(e.dataTransfer.files);
            }
          }}
        >
          <ChatQuotes quotes={draft.quotes} remove={q => save({quotes: current.current.quotes?.filter(x => x !== q)})} />
          {Boolean(
            currentOriginals.length ||
            doc ||
            clip ||
            draft.files?.length ||
            draft.pins?.length ||
            draft.full ||
            draft.originals?.length,
          ) && (
            <div className="cx-contexts">
              {workspace==="learning" && !apiBackend && draft.files?.some(f=>draft.themeSamples?.[f]?.length)
                &&
                <button type="button" className="cx-chip theme-redraw-choice"
                  aria-pressed={redrawAdded} title={t("将重绘要求加到消息里，发送后可能使用图片额度")}
                  onClick={()=>{
                    save({themeRedraw: !redrawAdded});
                    textRef.current?.focus();
                  }}>
                  <Palette size={12}/>{t("AI 重绘")}{redrawAdded?" ✓":""}
                </button>}
              {!!currentOriginals.length && (
                <button
                  className="cx-current"
                  title={t("将所选原件附给本轮对话")}
                  onClick={() => attachOriginals(currentOriginals)}
                >
                  <Plus size={12} />
                  <span>
                    {t("附上原件")} ·{" "}
                    {currentOriginals.map((a) => a.name).join(" / ")}
                  </span>
                </button>
              )}
              {doc && !(workspace==="research" && obj?.kind==="project") && !(workspace==="writing" && obj?.kind==="manuscript" && obj?.data?.ai_scope==="full") && !context?.reader?.asset_id && !clip && !draft.full && (
                <button
                  className="cx-current"
                  title={t("当前资料") + " · " + doc}
                  onClick={() => save({ full: contextRef() })}
                >
                  <FileText size={12} />
                  <span>
                    {t("附上全文")} · {doc}
                  </span>
                </button>
              )}
              {draft.originals?.map((a) => (
                <AttachmentChip
                  key={a.asset_id}
                  original
                  label={a.name}
                  remove={() =>
                    save({
                      originals: current.current.originals.filter(
                        (f) => f.asset_id !== a.asset_id,
                      ),
                    })
                  }
                />
              ))}
              {clips.map((item, i) => (
                <AttachmentChip
                  key={i}
                  label={item.image ? t("框选图像") + (clips.length > 1 ? " " + (i + 1) : "") : item.label || item.text || t("选区")}
                  preview={e => {
                    M("");
                    const trigger = e.currentTarget;
                    const composer = trigger.closest<HTMLElement>(".cx-composer");
                    setClipWindow(previewIndex === i ? null : { index: i, trigger, anchor: atButton(composer || trigger) });
                  }}
                  expanded={previewIndex === i}
                  controls={clipPreviewId}
                  remove={() => {
                    saveClips(draftClips(current.current).filter(c => c !== item));
                    setSelection({});
                    textRef.current?.focus({preventScroll:true});
                  }}
                />
              ))}
              {!!draft.pins?.length && (
                <AttachmentChip
                  label={draft.pins.length + " " + t("份资料")}
                  remove={() => save({ pins: [] })}
                />
              )}
              {draft.full && (
                <AttachmentChip
                  icon={<FileText size={12} />}
                  label={[draft.full.obj?.title, t("全文")]
                    .filter(Boolean)
                    .join(" · ")}
                  remove={() => save({ full: undefined })}
                />
              )}
              {draft.files?.map((f) => (
                <AttachmentChip
                  key={f}
                  label={f.replace(/^@(?:project|current)\/[^/]+\//, "")}
                  remove={() =>
                    save({
                      files: current.current.files.filter((x) => x !== f),
                      ...(!current.current.files.some(x => x !== f && current.current.themeSamples?.[x]?.length) && {themeRedraw: undefined, themePicker: undefined}),
                      themeSamples: Object.fromEntries(Object.entries(current.current.themeSamples ?? {}).filter(([name]) => name !== f)),
                    })
                  }
                />
              ))}
            </div>
          )}
          {!apiBackend && !active && draft.text?.startsWith("/") && draft.text !== "/compact" && "/compact".startsWith(draft.text) && (
            <button className="cx-compact-command" type="button" onClick={() => {
              save({ text: "/compact" });
              textRef.current?.focus();
            }}>
              <code>/compact</code> {t("压缩此对话的上下文")}
            </button>
          )}
          <textarea
            ref={textRef}
            onPaste={(e) => {
              if (e.clipboardData.files.length) {
                e.preventDefault();
                upload(Array.from(e.clipboardData.files));
              }
            }}
            aria-label={t("向助手提问")}
            placeholder={
              active
                  ? t("补充指令，调整当前任务…")
                  : t("给 {name} 发送消息…", { name: connection?.label || "AI" })
            }
            lang={contentLanguage(draft.text)}
            value={draft.text || ""}
            onChange={(e) => save({ text: e.target.value })}
            onBlur={() => { waitingEnter.current = null; }}
            onKeyDown={(e) => {
              if (e.key === "Escape") waitingEnter.current = null;
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                e.nativeEvent.keyCode !== 229
              ) {
                e.preventDefault();
                if (canSend && !active && !chosen && connection && modelLoading &&
                    !switching && !sending && !uploading) {
                  waitingEnter.current = { draft: current.current, group };
                } else {
                  waitingEnter.current = null;
                  send();
                }
              }
            }}
          />
          <div className="cx-tools">
            <IconButton
              label={t("添加上下文")}
              aria-expanded={["attach", "files", "library", "variants"].includes(menu)}
              onClick={() => M(menu === "attach" ? "" : "attach")}
            >
              <Plus size={18} />
            </IconButton>
            <button
              className="cx-model"
              aria-label={t("模型")}
              aria-expanded={menu === "model"}
              translate="no"
              title={modelChoice || t(connection ? "选择模型" : "模型与连接")}
              aria-haspopup="dialog"
              onClick={() => connection ? chooseSetting("model") : openModelSettings()}
            >
              <span>
                {chosen?.label || t(connection ? "选择模型" : "模型与连接")}
              </span>
              <ChevronDown size={11} />
            </button>
            {(chosen?.efforts.length > 0) && (
              <button
                className="cx-effort"
                aria-label={t("思考深度")}
                title={t("思考深度") + " · " + depthLabel(effortChoice)}
                aria-haspopup="dialog"
                aria-expanded={menu === "effort"}
                onClick={() => chooseSetting("effort")}
              >
                <Gauge size={13} aria-hidden="true" />
                <span translate="no">{depthLabel(effortChoice || defaultDepth)}</span>
                <ChevronDown size={11} />
              </button>
            )}
            <span className="spacer" />
            {uploading && <LoaderCircle className="cx-spin" size={14} />}
            {active && (
              <button
                className="cx-send"
                title={t("停止运行")}
                aria-label={t("停止运行")}
                onClick={() =>
                  api("agent-runs/" + active.id + "/cancel", "POST")
                    .then(() => Tick((x) => x + 1))
                    .catch((e) => report(e.message))
                }
              >
                <span className="cx-stop" />
              </button>
            )}
            <button
              className="cx-send"
              title={t(active ? "发送补充指令" : "发送")}
              aria-label={t(active ? "发送补充指令" : "发送")}
              disabled={(!active && (!connection || !chosen || switching)) || sending || uploading || !canSend}
              onClick={send}
            >
              <ArrowUp size={17} />
            </button>
          </div>
        </div>
        <div className="cx-status">
          <span className="spacer" />
          <button
            className="cx-local"
            aria-label={t("查看用量")}
            title={t("查看用量")}
            aria-expanded={menu === "usage"}
            onClick={() => {
              if (menu === "usage") M("");
              else {
                M("usage");
                syncUsage(!apiBackend);
              }
            }}
          >
            <Terminal size={11} />
            <span>
              {connection?.label || "AI"} · {t("用量")}
            </span>
          </button>
        </div>
        <input
          type="file"
          multiple
          hidden
          ref={picker}
          onChange={(e) => upload(e.target.files)}
        />
        {workspace === "learning" && <input type="file" ref={themePicker} multiple accept="image/png,image/jpeg,image/webp,image/gif,image/apng,.apng" hidden
          onChange={(e) => upload(e.target.files, true)} />}
        {menu === "attach" && (
          <div className="cx-menu" role="dialog" aria-label={t("添加上下文")}>
            <strong>{t("添加上下文")}</strong>
            <button
              onClick={() => {
                M("");
                picker.current?.click();
              }}
            >
              <Paperclip size={14} />
              {t("附加文件…")}
            </button>
            {workspace === "learning" && !textOnlyCli && <button onClick={() => {
              M("");
              themePicker.current?.click();
            }}>
              <Palette size={14} />
              {t("从图片设计主题…")}
            </button>}
            <button onClick={() => browse()}>
              <FolderOpen size={14} />
              {t("工作区文件…")}
            </button>
            <button
              onClick={() => {
                Query("");
                Matches([]);
                M("library");
              }}
            >
              <FolderOpen size={14} />
              {t("从馆藏添加原件…")}
            </button>
            {obj?.id && (
              <button
                onClick={() => {
                  if (context?.reader?.originals?.length)
                    attachOriginals(context.reader.originals);
                  else save({ full: contextRef() });
                  M("");
                  textRef.current?.focus();
                }}
              >
                <FileText size={14} />
                {t("附上当前资料全文")}
              </button>
            )}
          </div>
        )}
        {menu === "library" && (
          <div
            className="cx-menu"
            role="dialog"
            aria-label={t("从馆藏添加原件")}
          >
            <input
              autoFocus
              aria-label={t("搜索馆藏条目")}
              placeholder={t("搜索馆藏条目")}
              value={query}
              onChange={(e) => Query(e.target.value)}
            />
            {matches.map((w) => (
              <button key={w.id} onClick={() => chooseWorks([w.id])}>
                <FileText size={13} />
                {w.title}
              </button>
            ))}
          </div>
        )}
        {menu === "variants" && (
          <div
            className="cx-menu"
            role="dialog"
            aria-label={t("选择要附上的版本")}
          >
            <strong>{t("选择要附上的版本")}</strong>
            {choices.map((a) => (
              <button
                key={a.asset_id}
                onClick={() => {
                  attachOriginals([a]);
                  Choices(choices.filter((v) => v.work_id !== a.work_id));
                  if (!choices.some((v) => v.work_id !== a.work_id)) M("");
                }}
              >
                <Paperclip size={13} />
                {a.name}
              </button>
            ))}
          </div>
        )}
        {menu === "files" && (
          <div className="cx-menu" role="dialog" aria-label={t("工作区文件")}>
            <strong>
              {t("工作区文件")}
              {dir === "." ? "" : " · " + dir}
            </strong>
            {dir !== "." && (
              <button
                onClick={() =>
                  browse(dir.split("/").slice(0, -1).join("/") || ".")
                }
              >
                <ArrowLeft size={13} />
                {t("上一级")}
              </button>
            )}
            {!sharedFiles.length && <small>{t("暂无工作文件")}</small>}
            {sharedFiles.map((f) => (
              <div className="cx-shared-file" key={f.path}>
                <button
                  onClick={() => {
                    if (f.directory) browse(f.path);
                    else {
                      save({
                        files: [
                          ...new Set([
                            ...(current.current.files || []),
                            f.path,
                          ]),
                        ],
                      });
                      M("");
                    }
                  }}
                >
                  {f.directory ? (
                    <FolderOpen size={13} />
                  ) : (
                    <FileText size={13} />
                  )}
                  <span>{f.path.split("/").at(-1)}</span>
                </button>
                {!f.directory && (
                  <a
                    aria-label={t("下载") + " " + f.path}
                    href={
                      "/api/v1/chat/" +
                      workspace +
                      "/files?path=" +
                      encodeURIComponent(f.path)
                    }
                    download
                  >
                    <ArrowDown size={13} />
                  </a>
                )}
              </div>
            ))}
          </div>
        )}
        {menu === "usage" && (
          <div
            className="cx-menu cx-usage-menu"
            role="dialog"
            aria-label={t("查看用量")}
            title={t("查看用量")}
          >
            <strong>
              {t(cloud ? "本月 API 估算" : apiBackend ? "任务用量" : "Codex 账户额度")}
            </strong>
            {cloud ? (
              <div>
                {usage.api_month?.month_utc} UTC ·{" "}
                {usage.api_month ? !usage.api_month.metered_requests && usage.api_month.unpriced_requests ? "—" : dollars(usage.api_month.estimated_usd) : "…"}
                {!!usage.api_month?.unpriced_requests && (
                  <small>
                    {t("费用未知的请求")} · {usage.api_month.unpriced_requests}
                  </small>
                )}
              </div>
            ) : (
              !apiBackend && <AccountLimits cli={usage.cli} />
            )}
            <ConversationUsage turns={turns} />
            {(usage.error || usageError) && (
              <small>{t(usage.error || usageError)}</small>
            )}
            <button disabled={syncing} onClick={() => syncUsage(!apiBackend)}>
              {t(syncing ? "同步中…" : "刷新用量")}
            </button>
          </div>
        )}
        {menu === "model" && (
          <div
            className="cx-menu cx-models"
            role="dialog"
            aria-label={t("模型")}
          >
            <div className="cx-model-heading">
              <strong>{connection?.label || t("模型")}</strong>
              <IconButton label={t("刷新模型列表")} disabled={modelLoading} onClick={catalog.refresh}>
                <RefreshCw size={13} className={modelLoading ? "cx-spin" : ""} />
              </IconButton>
            </div>
            {active && <small>{t("从下一轮对话生效")}</small>}
            {modelError && <small>{modelError}</small>}
            {models.map((m) => (
              <button
                key={m.id}
                aria-pressed={modelChoice === m.id}
                title={m.id}
                onClick={() => pickModel(m.id)}
              >
                <span translate="no">{m.label || m.id}</span>
                {modelChoice === m.id && <Check size={13} />}
              </button>
            ))}
          </div>
        )}
        {menu === "effort" && (
          <div className="cx-menu cx-effort-menu" role="dialog" aria-label={t("思考深度")}>
            <strong>{t("思考深度")}</strong>
            {active && <small>{t("从下一轮对话生效")}</small>}
            {modelLoading && <small>{t("正在读取模型…")}</small>}
            {modelError && <small>{modelError}</small>}
            {["", ...(chosen?.efforts || [])].map((effort) => (
              <button
                key={effort}
                aria-label={depthLabel(effort)}
                aria-pressed={effortChoice === effort}
                onClick={() => {
                  save({ connection:group, model:modelChoice, effort });
                  M("");
                  textRef.current?.focus({ preventScroll: true });
                }}
              >
                <span translate="no">{depthLabel(effort)}{!effort && defaultDepth && <small className="cx-default-effort">{depthLabel(defaultDepth)}</small>}</span>
                {effortChoice === effort && <Check size={13} />}
              </button>
            ))}
          </div>
        )}
      </div>
    </>
  );
}
