import { WorkTitle } from "./ChatText";
import React, { useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { api, Button, ErrorLine, useLoad } from "./shared";
import { localeTag, t } from "./locale";

function Timeline({ rev }: { rev: number }) {
  const [pages, setPages] = useState<number[]>([]);
  const before = pages.at(-1);
  const [result, error] = useLoad(
    async () => ({
      before,
      data: await api(
        "literature/history" +
          (before === undefined ? "" : "?before=" + before),
      ),
    }),
    [before, rev],
  );
  const page = result?.before === before ? result?.data : null;
  const fmt = new Intl.DateTimeFormat(localeTag(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return (
    <>
      <ErrorLine text={error} />
      {!page && !error && <small role="status">{t("正在读取…")}</small>}
      {page?.items.length === 0 && <p>{t("暂无馆藏整理记录。")}</p>}
      {page?.items.length > 0 && (
        <ol className="catalog-versions">
          {page.items.map((v) => (
            <li key={v.minute}>
              <time dateTime={new Date(v.minute * 1000).toISOString()}>
                {fmt.format(v.minute * 1000)}
              </time>
              <small>
                {[
                  [v.directory, "目录变更"],
                  [v.organize, "文献整理"],
                  [v.taxonomy, "分类变更"],
                  [v.undone, "已撤销"],
                ]
                  .filter(([count]) => count > 0)
                  .map(([count, label]) => t(label) + " " + count)
                  .join(" · ")}
              </small>
            </li>
          ))}
        </ol>
      )}
      {(pages.length > 0 || page?.next != null) && (
        <div className="version-paging">
          <Button
            disabled={!pages.length}
            onClick={() => setPages(pages.slice(0, -1))}
          >
            <ChevronLeft size={14} />
            {t("较新记录")}
          </Button>
          <Button
            disabled={page?.next == null}
            onClick={() => setPages([...pages, page.next])}
          >
            {t("较早记录")}
            <ChevronRight size={14} />
          </Button>
        </div>
      )}
    </>
  );
}

function Trash({ rev, act, refresh }: any) {
  const [items, error] = useLoad(() => api("literature/trash"), [rev]);
  return (
    <>
      <ErrorLine text={error} />
      {items?.length === 0 && <p>{t("回收站为空。")}</p>}
      {items?.map((w) => (
        <div key={w.id} className="setting-row">
          <span className="grow"><WorkTitle text={w.title} /></span>
          <Button
            onClick={() =>
              act(async () => {
                await api("changes/" + w.change_id + "/undo", "POST");
                refresh();
              })
            }
          >
            {t("恢复到馆藏")}
          </Button>
        </div>
      ))}
    </>
  );
}

export function CatalogHistory(props: any) {
  const [history, setHistory] = useState(false),
    [trash, setTrash] = useState(false);
  return (
    <div className="catalog-archive-tools">
      <details onToggle={(e) => setHistory(e.currentTarget.open)}>
        <summary>{t("馆藏整理历史")}</summary>
        {history && <Timeline rev={props.rev} />}
      </details>
      <details onToggle={(e) => setTrash(e.currentTarget.open)}>
        <summary>{t("馆藏回收站")}</summary>
        {trash && <Trash {...props} />}
      </details>
    </div>
  );
}
