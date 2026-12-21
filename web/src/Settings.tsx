import React, { useState } from "react";
import {
  Archive,
  Check,
  CircleHelp,
  FolderSearch,
  Palette,
  RefreshCw,
} from "lucide-react";
import { api, Button, ErrorLine, Field, Row, useLoad } from "./shared";
import { useDesk } from "./workspaceUI";
import { iconSizes, papers, ThemeChoices, useAppearance } from "./appearance";
import { CatalogHistory } from "./CatalogHistory";
import { tr } from "./writingUtils";
import { PreferenceNotice } from "./PreferenceNotice";
import { t } from "./locale";

const Storage = React.lazy(() =>
  import("./Storage").then(({ Storage }) => ({ default: Storage })),
);

const sections = [
  ["appearance", "外观与语言", Palette],
  ["library", "文献与搜索", FolderSearch],
  ["archive", "存储与备份", Archive],
] as const;
type Section = (typeof sections)[number][0];
type Props = {
  app: Row;
  openProject: (row: Row) => void;
  rev: number;
  act: (fn: () => Promise<unknown>) => Promise<unknown>;
  refresh: () => void;
  setup: () => void;
  languageSelect: React.ReactNode;
  chatTextSize: string;
  chooseChatTextSize: (size: string) => void;
};

export function Settings(props: Props) {
  const [section, setSection] = useState<Section>("appearance");
  const [visited, setVisited] = useState<Section[]>(["appearance"]);
  const select = (next: Section) => {
    setSection(next);
    setVisited((prev) => (prev.includes(next) ? prev : [...prev, next]));
  };
  // Keep drafts while moving between sections. Fetch each section only on first use.
  const content = {
    appearance: <Appearance {...props} />,
    library: <LibrarySettings {...props} />,
    archive: (
      <React.Suspense
        fallback={<p>{tr("Loading storage…", "正在读取存储信息…")}</p>}
      >
        <Storage {...props} appearance={() => select("appearance")}>
          <details className="preference-details">
            <summary>{t("馆藏记录")}</summary>
            <CatalogHistory
              rev={props.rev}
              act={props.act}
              refresh={props.refresh}
            />
          </details>
        </Storage>
      </React.Suspense>
    ),
  };
  return (
    <div className="preferences">
      <nav className="preferences-nav" aria-label={t("设置分类")}>
        <select
          aria-label={t("设置分类")}
          value={section}
          onChange={(e) => select(e.target.value as Section)}
        >
          {sections.map(([key, name]) => (
            <option key={key} value={key}>
              {t(name)}
            </option>
          ))}
        </select>
        {sections.map(([key, name, Icon]) => (
          <button
            key={key}
            type="button"
            aria-current={key === section ? "page" : undefined}
            onClick={() => select(key)}
          >
            <Icon size={16} aria-hidden="true" />
            {t(name)}
          </button>
        ))}
        <div className="preferences-about">
          <button
            onClick={props.setup}
            title={t("首次使用向导")}
            aria-label={t("首次使用向导")}
          >
            <CircleHelp size={16} />
            <span>{t("首次使用向导")}</span>
          </button>
          <small translate="no">Research Atlas · {props.app.version}</small>
        </div>
      </nav>
      {sections.map(
        ([key, name]) =>
          visited.includes(key) && (
            <section
              key={key}
              className="preferences-panel"
              hidden={section !== key}
              aria-label={t(name)}
            >
              <div>
                <h1>{t(name)}</h1>
                {content[key]}
              </div>
            </section>
          ),
      )}
    </div>
  );
}

function Line({
  name,
  hint,
  children,
}: {
  name: string;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="preference-row">
      <div>
        {name}
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  );
}

function Appearance({
  languageSelect,
  chatTextSize,
  chooseChatTextSize,
}: Props) {
  const ui = useDesk();
  const { iconSize, paperChoice, change } = useAppearance();
  return (
    <>
      <ThemeChoices />
      <Line name={t("界面语言")}>{languageSelect}</Line>
      <Line name={t("PDF 纸色")} hint={t("切换主题后，PDF 会重新跟随界面。")}>
        <select
          aria-label={t("PDF 纸色")}
          value={paperChoice}
          onChange={(e) =>
            change({ pdf_paper: e.target.value as typeof paperChoice })
          }
        >
          <option value="auto">{t("跟随界面")}</option>
          {Object.entries(papers).map(([key, paper]) => (
            <option key={key} value={key}>
              {t(paper.label)}
            </option>
          ))}
        </select>
      </Line>
      <h2>{t("文字与图标大小")}</h2>
      <Line name={t("界面字号")}>
        <select
          aria-label={t("界面字号")}
          value={ui.settings.scale}
          onChange={(e) => ui.change({ scale: Number(e.target.value) })}
        >
          {[100, 115, 130, 150, 175, 200].map((v) => (
            <option key={v} value={v}>
              {v}%
            </option>
          ))}
        </select>
      </Line>
      <Line name={t("界面图标大小")}>
        <select
          aria-label={t("界面图标大小")}
          value={iconSize}
          onChange={(e) => change({ icon_size: Number(e.target.value) })}
        >
          {iconSizes.map((v) => (
            <option key={v} value={v}>
              {v}%
            </option>
          ))}
        </select>
      </Line>
      <Line name={t("编辑器字号")}>
        <select
          aria-label={t("编辑器字号")}
          value={ui.settings.editorSize || 14}
          onChange={(e) => ui.change({ editorSize: Number(e.target.value) })}
        >
          {[12, 14, 16, 18, 20, 24, 28].map((v) => (
            <option key={v} value={v}>
              {v} px
            </option>
          ))}
        </select>
      </Line>
      <Line name={t("对话字号")}>
        <select
          aria-label={t("对话字号")}
          value={chatTextSize}
          onChange={(e) => chooseChatTextSize(e.target.value)}
        >
          <option value="small">{t("较小")}</option>
          <option value="standard">{t("标准")}</option>
          <option value="large">{t("较大")}</option>
        </select>
      </Line>
    </>
  );
}

function useUpdate({ act, refresh }: Props) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  async function run(fn: () => Promise<unknown>, message = "") {
    setBusy(true);
    setNotice("");
    try {
      await act(async () => {
        await fn();
        setNotice(message);
      });
    } finally {
      setBusy(false);
    }
  }
  function save(values: Row, message = "") {
    return run(async () => {
      await api("settings", "PATCH", values);
      refresh();
    }, message);
  }
  return { busy, run, save, notice, clear: () => setNotice("") };
}

const sources: Record<string, string> = {
  inspire: "INSPIRE",
  crossref: "Crossref",
  arxiv: "arXiv",
  ads: "NASA ADS",
  openalex: "OpenAlex",
  unpaywall: "Unpaywall",
};

function LibrarySettings(props: Props) {
  const prefs = props.app.preferences;
  const { busy, run, save, notice, clear } = useUpdate(props);
  const [items, error] = useLoad(() => api("connectors"), [], []);
  const [model, setModel] = useState(prefs.embedding_model || "");
  const dirty = model.trim() !== (prefs.embedding_model || "");
  const [concurrency, choose] = useState(prefs.concurrency ?? 3);
  const [savingLimit, saving] = useState(false);
  React.useEffect(() => choose(prefs.concurrency ?? 3), [prefs.concurrency]);
  function setLimit(next: number) {
    choose(next);
    saving(true);
    void props.act(async () => {
      try {
        await api("settings", "PATCH", { concurrency: next });
        props.refresh();
      } catch (error) {
        choose(concurrency);
        throw error;
      } finally {
        saving(false);
      }
    });
  }
  return (
    <>
      <h2>{t("导入与索引")}</h2>
      <Line
        name={t("同时处理的任务数")}
        hint={t("重启后生效。文献分析并发数在「后台任务」中调整。")}
      >
        <select
          aria-label={t("同时处理的任务数")}
          disabled={savingLimit}
          value={concurrency}
          onChange={(e) => setLimit(Number(e.target.value))}
        >
          {[2, 3, 4, 5, 6].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </Line>
      <Line
        name={t("全文搜索")}
        hint={t("已入库的文章搜不到时，可以重建索引。")}
      >
        <Button
          disabled={busy}
          onClick={() =>
            run(() => api("indexes", "POST", {}), "已加入后台任务")
          }
        >
          <RefreshCw size={14} />
          {t("重建搜索索引")}
        </Button>
      </Line>
      <details className="preference-details">
        <summary>{t("语义搜索")}</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (dirty) void save({ embedding_model: model.trim() }, "已保存");
          }}
        >
          <Field name={t("Ollama embedding 模型")}>
            <input
              value={model}
              translate="no"
              onChange={(e) => {
                setModel(e.target.value);
                clear();
              }}
            />
          </Field>
          <div className="preference-actions">
            <Button
              disabled={busy || !prefs.embedding_model || dirty}
              onClick={() =>
                run(
                  () => api("indexes", "POST", { semantic: true }),
                  "已加入后台任务",
                )
              }
            >
              {t("建立向量索引")}
            </Button>
            <Button type="submit" primary disabled={busy || !dirty}>
              {t("保存")}
            </Button>
          </div>
        </form>
      </details>
      <h2>{t("文献来源")}</h2>
      <p>{t("需要配置的来源会显示对应的环境变量名称。")}</p>
      <ErrorLine text={error} />
      {items.map((item: Row) => (
        <Line
          name={sources[item.id] || item.id}
          key={item.id}
          hint={
            !item.configured && <code translate="no">{item.secret_ref}</code>
          }
        >
          <span className="source-status" data-ready={!!item.configured}>
            {item.configured && <Check size={14} />}
            {t(item.configured ? "可发起检索" : "待配置")}
          </span>
        </Line>
      ))}
      <PreferenceNotice notice={notice && t(notice)} dismiss={clear} />
    </>
  );
}
