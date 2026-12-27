import { WorkTitle } from "./ChatText";
import { Plus, Search } from "lucide-react";
import { ResourceCollection } from "./workspaceUI";
import { t } from "./locale";
import React, { useEffect, useState } from "react";
import { api, Button, ErrorLine, Field, L, Modal, Row } from "./shared";

export function GlobalSearch({ open, close, quick }: any) {
  const [q, Q] = useState(""),
    [result, R] = useState<{ query: string; rows: Row[] }>({
      query: "",
      rows: [],
    }),
    [error, E] = useState("");
  const rows = result.query === q ? result.rows : [];
  useEffect(() => {
    let active = true;
    const t = setTimeout(async () => {
      try {
        const x = q ? await api("search?q=" + encodeURIComponent(q)) : [];
        if (active) R({ query: q, rows: x });
      } catch (e) {
        if (active) E(e.message);
      }
    }, 160);
    return () => {
      active = false;
      clearTimeout(t);
    };
  }, [q]);
  return (
    <Modal wide title={t("全局搜索")} close={close}>
      <label className="search-form">
        <Search size={18} />
        <input
          autoFocus
          value={q}
          onChange={(e) => Q(e.target.value)}
          placeholder={t("检索作品、问题、笔记或原文短句")}
        />
      </label>
      <ErrorLine text={error} />
      {!q && quick && (
        <button className="global-quick" onClick={quick}>
          <Plus size={15} />
          {t("随手记")} <kbd>⇧ ⌘ J</kbd>
        </button>
      )}
      <div className="search-results">
        <ResourceCollection
          scope={"global-search:" + q}
          rows={rows}
          toTarget={(r) => ({ id: r.object, kind: r.kind, title: r.title })}
          open={(r) => {
            close();
            open(
              { id: r.object, kind: r.kind, title: r.title },
              r.asset
                ? { asset_id: r.asset, pdf_page_index: r.page }
                : undefined,
            );
          }}
          render={(r) => (
            <div className="hit">
              <strong>{r.kind === "work" ? <WorkTitle text={r.title} /> : r.title}</strong>
              <small>
                {L(r.kind)} · {L(r.category)}
                {r.page != null ? " · PDF " + (r.page + 1) : ""}
              </small>
              <span>{r.body.slice(0, 150)}</span>
            </div>
          )}
        />
        {q && !rows.length && <p>{t("暂无本地命中。")}</p>}
      </div>
    </Modal>
  );
}
export function FirstUse({ app, finish, languageSelect }: any) {
  const [step, stepTo] = useState(0);
  const [profile, profileTo] = useState(app.preferences.profile || {});
  const [folders, setFolders] = useState({
    notes_subfolder: app.preferences.notes_subfolder || "",
    manuscripts_subfolder: app.preferences.manuscripts_subfolder || "",
  });
  const preferences = { profile, ...folders };
  const close = () => finish({}, "");
  return (
    <Modal
      title={t("开始使用 Research Atlas")}
      close={close}
      className="setup-guide"
    >
      {step === 0 ? (
        <>
          <Field name={t("界面语言")}>{languageSelect}</Field>
          <h3>{t("资料保存位置")}</h3>
          <p>
            {t("当前资料库")} <code>{app.data}/</code>
          </p>
          <p>
            {t(
              "项目文件保存在你打开的文件夹中。下面的子目录只用于资料库内的笔记和稿件。",
            )}
          </p>
          {Object.entries(folders).map(([key, value]) => (
            <Field
              key={key}
              name={
                key === "notes_subfolder"
                  ? t("新笔记的子目录（可选）")
                  : t("新稿件的子目录（可选）")
              }
            >
              <input
                value={value}
                placeholder={key === "notes_subfolder" ? "reading" : "papers"}
                onChange={(e) =>
                  setFolders({ ...folders, [key]: e.target.value })
                }
              />
            </Field>
          ))}
          <details>
            <summary>{t("使用独立资料库")}</summary>
            {navigator.userAgent.includes("AtlasDesktop/") ? (
              <p>{t("在 Mac 菜单栏选择“文件”中的“打开已有资料库…”，选择包含 atlas.sqlite 的文件夹。")}</p>
            ) : <>
            <p>{t("使用其他项目内目录时，从终端启动独立资料库。")}</p>
            <pre translate="no">
              ./atlasctl start --data my-library --port 8770
            </pre>
            </>}
          </details>
          <Button primary onClick={() => stepTo(1)}>
            {t("继续")}
          </Button>{" "}
          <Button onClick={close}>{t("跳过设置")}</Button>
        </>
      ) : (
        <>
          <h3>{t("资料来源与助手")}</h3>
          <div className="setting-row">
            <small>{t("所有工作区共用已添加的 CLI 和 API 连接。")}</small>
            <Button onClick={() => finish(preferences, "models")}>
              {t("模型与连接")}
            </Button>
          </div>
          {["orcid", "inspire"].map((k) => (
            <Field key={k} name={k === "orcid" ? "ORCID" : "INSPIRE author ID"}>
              <input
                value={profile[k] || ""}
                onChange={(e) => profileTo({ ...profile, [k]: e.target.value })}
              />
            </Field>
          ))}
          <p>
            {t(
              "作者标识可稍后核对。打开馆藏后，可以拖入文章，也可以让 AI 帮你入库。",
            )}
          </p>
          <div className="actions">
            <Button onClick={() => stepTo(0)}>{t("上一步")}</Button>
            <Button onClick={() => finish(preferences, "settings")}>
              {t("检查设置")}
            </Button>
            <Button primary onClick={() => finish(preferences, "literature")}>
              {t("打开馆藏")}
            </Button>
            <Button onClick={() => finish(preferences, "")}>{t("完成")}</Button>
          </div>
        </>
      )}
    </Modal>
  );
}
