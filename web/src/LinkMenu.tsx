import { useEffect, useRef, useState } from "react";
import { api, Modal } from "./shared";
import { FilePdf } from "./FilePdf";
import { t } from "./locale";
import { moreActions } from "./MenuOptions";
import type { EntryAction } from "./workspaceUI";
import { linkAt, markdownLink, projectLinkEvent, readableAddress, type LinkTarget } from "./linkTargets";

type Intent = "open" | "preview" | "reveal" | "quickLook" | "defaultApp" | "copyPath";
type Request = {link: LinkTarget; intent: Intent};
const command = "atlas:link-action";
function request(link: LinkTarget, intent: Intent) {
  window.dispatchEvent(new CustomEvent<Request>(command, {detail: {link, intent}}));
}
function separate(link: LinkTarget) {
  window.open(link.href, "_blank", "noopener,noreferrer");
}
function download(link: LinkTarget) {
  const a = document.createElement("a");
  a.href = link.href;
  a.download = link.name;
  document.body.append(a);
  a.click();
  a.remove();
}

// Keep opening choices, references and selection actions in separate groups.
export function linkActions(link: LinkTarget, extra: EntryAction[]): EntryAction[] {
  const desktop = /AtlasDesktop\//.test(navigator.userAgent);
  const actions: EntryAction[] = [];
  const choices: EntryAction[] = [];
  const copy = (label:string, value:string, divider = false) =>
    (link.action ? choices : actions).push({label, divider, run: () => void navigator.clipboard.writeText(value)});
  if (link.kind === "web") {
    actions.push({label:t("在默认浏览器中打开"), run: () => separate(link)});
    if (desktop) actions.push({label:t("在 Atlas 浏览器中打开"), browserUrl:link.href});
    copy(t("复制链接地址"), link.href, true);
  } else {
    const alternatives: EntryAction[] = [];
    if (link.preview) {
      actions.push({label:t("在 Atlas 中打开"), run: () => request(link, "open")});
      if (link.action) alternatives.push({label:t("在浮窗中预览"), run: () => request(link, "preview")});
    }
    if (link.preview !== "text" && (link.preview || /\.html?$/i.test(link.name)))
      alternatives.push({label:t("在独立窗口打开"), run: () => separate(link)});
    if (desktop && link.action) {
      if (/\.(?:pdf|png|jpe?g|webp|gif|avif)$/i.test(link.name))
        alternatives.push({label:t("在默认应用中打开"), run: () => request(link, "defaultApp")});
      alternatives.push({label:t("快速查看"), run: () => request(link, "quickLook")});
    }
    if (alternatives.length > 1) actions.push(moreActions(t("其他打开方式"), alternatives));
    else actions.push(...alternatives);
    if (link.action) {
      actions.push({label:t("在文件夹中显示"), run: () => request(link, "reveal")});
    }
    actions.push({label:t("下载文件"), run: () => download(link)});
    if (link.action) {
      actions.push({label:t("复制路径"), divider:true, run: () => request(link, "copyPath")});
      copy(t("复制链接地址"), readableAddress(link));
    }
    copy(t("复制文件名"), link.name, !link.action);
  }
  if (link.label !== link.href && link.label !== link.name && !extra.some(a => a.label === t("复制")))
    copy(t("复制链接文字"), link.label);
  if (link.kind === "web" || link.action) copy(t("复制为 Markdown 链接"), markdownLink(link));
  if (choices.length) actions.push(moreActions(t("更多复制选项"), choices));
  const selected = extra.filter(a => a.label === t("复制"));
  if (selected.length && actions.length) actions[0].divider = true;
  return [...selected, ...actions, ...extra.filter(a => !selected.includes(a)).map((a,i) => i ? a : {...a, divider:true})];
}

function TextPreview({url}:{url:string}) {
  const [text, show] = useState("");
  useEffect(() => {
    const ctrl = new AbortController();
    async function read() {
      const limit = 1024 * 1024;
      const res = await fetch(url, {signal:ctrl.signal, headers:{Range:"bytes=0-" + limit}});
      if (!res.ok) throw Error();
      const reader = res.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let total = 0, result = "";
      try {
        while (total <= limit) {
          const {done, value} = await reader.read();
          if (done) break;
          result += decoder.decode(value.subarray(0, limit-total), {stream:true});
          total += value.length;
        }
        show(total > limit ? result + "\n\n" + t("仅预览前 1 MiB，请下载查看完整文件。") : result + decoder.decode());
      } finally { void reader.cancel().catch(() => {}); }
    }
    read().catch(() => { if (!ctrl.signal.aborted) show(t("无法预览此文件。")); });
    return () => ctrl.abort();
  }, [url]);
  return <pre style={{overflow:"auto", whiteSpace:"pre-wrap", overflowWrap:"anywhere"}}>{text}</pre>;
}

export function LinkNavigation() {
  const [preview, show] = useState<{link:LinkTarget; error?:string}>();
  const ticket = useRef(0);
  useEffect(() => {
    async function handle({link, intent}:Request) {
      const seq = intent === "open" || intent === "preview" ? ++ticket.current : ticket.current;
      try {
        if (link.action) {
          const action = intent === "reveal" || intent === "quickLook" || intent === "defaultApp" ? intent : "locate";
          const info = await api(link.action, "POST", {path:link.path, action});
          if (action !== "locate") return;
          if (intent === "copyPath") return await navigator.clipboard.writeText(info.path);
          if (seq !== ticket.current) return;
          if (intent === "open" && info.owner && info.relative) {
            const detail = {owner:info.owner, module:info.module, relative:info.relative, page:link.page};
            if (!window.dispatchEvent(new CustomEvent(projectLinkEvent, {detail, cancelable:true}))) {
              show(undefined);
              return;
            }
          }
        }
        show({link});
      } catch (err) {
        if (seq === ticket.current) show({link, error:err instanceof Error ? err.message : t("无法预览此文件。")});
      }
    }
    function run(e:Event) { void handle((e as CustomEvent<Request>).detail); }
    function click(e:MouseEvent) {
      if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const link = linkAt(e.target);
      if (!link || (!link.preview && link.kind !== "web")) return;
      e.preventDefault();
      if (link.kind === "web") separate(link);
      else void handle({link, intent:"open"});
    }
    document.addEventListener("click", click);
    window.addEventListener(command, run);
    return () => {
      ++ticket.current;
      document.removeEventListener("click", click);
      window.removeEventListener(command, run);
    };
  }, []);
  if (!preview) return null;
  const {link, error} = preview;
  const url = link.href.split("#")[0];
  return <Modal title={link.name} close={() => { ++ticket.current; show(undefined); }}
      wide={!error} className="link-preview" style={error ? undefined : {
        width:"min(1100px, 94vw)", height:"82dvh", display:"flex", flexDirection:"column", overflow:"hidden"}}>
    {error ? <p role="alert">{error}</p> :
      link.preview === "pdf" ? <div style={{flex:1, minHeight:0, display:"grid", gridTemplateRows:"minmax(0,1fr)", gridTemplateColumns:"minmax(0,1fr)"}}>
        <FilePdf url={url} title={link.name} linkPage={link}/>
      </div> :
      link.preview === "image" ? <img src={url} alt={link.name} style={{objectFit:"contain", minHeight:0, width:"100%", flex:1}}
        onError={() => show({link,error:t("无法预览此文件。")})}/> :
      <TextPreview key={url} url={url}/>}
  </Modal>;
}
