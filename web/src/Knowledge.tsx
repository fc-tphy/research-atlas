import { WorkTitle } from "./ChatText";
import { ResourceCollection } from "./workspaceUI";
import { t } from "./locale";
import React, { useState } from "react";
import {
  ArrowDownWideNarrow,
  BookMarked,
  Compass,
  Eye,
  Search,
  SlidersHorizontal,
  Star,
  UserRoundCheck,
} from "lucide-react";
import {
  api,
  Button,
  Chip,
  Empty,
  Field,
  L,
  Modal,
  Row,
  Rows,
  useLoad,
} from "./shared";
export function Recommendations({ scope = "", act, refresh, open, rev }: any) {
  const [model] = useLoad(
    () => api("recommendations?scope=" + scope),
    [scope, rev],
  );
  const [coverage, S] = useState(false);
  if (!model) return null;
  return (
    <section className="card padded">
      <div className="section-head">
        <h2>{t("推荐阅读")}</h2>
        <Button onClick={() => S(!coverage)}>
          <Compass size={14} />
          {t("兴趣覆盖")}
        </Button>
      </div>
      {coverage && (
        <>
          <div className="coverage">
            {model.coverage.map((topic) => (
              <div key={topic.topic}>
                <b>{topic.topic}</b>
                <small>
                  {t("{n} 篇 · {a} 份摘要 · {f} 份全文", {
                    n: topic.works,
                    a: topic.abstracts,
                    f: topic.files,
                  })}
                </small>
              </div>
            ))}
          </div>
          {model.sources.map((s, i) => (
            <div key={i} className="item-line">
              {s.provider} · {s.query} · {L(s.status)} · {s.count}
            </div>
          ))}
        </>
      )}
      {model.items.length ? (
        <ResourceCollection
          scope={"recommend:" + scope}
          rows={model.items.map((r) => ({
            ...r,
            id: r.work.id,
            title: r.work.title,
            kind: "work",
          }))}
          open={(r) => open(r.work)}
          render={(r) => (
            <div className="candidate">
              <strong><WorkTitle text={r.work.title} /></strong>
              <p>
                {r.reasons
                  .map(
                    (v) =>
                      v.topics?.join("、") ||
                      v.source ||
                      (v.queue
                        ? "队列序号 " + v.queue
                        : L(v.dimension) +
                          " " +
                          (v.value ?? "") +
                          " × " +
                          v.weight),
                  )
                  .join(" · ")}
              </p>
              <div className="toolbar">
                {[
                  ["useful", "有帮助"],
                  ["defer", "稍后读"],
                  ["irrelevant", "与当前目标无关"],
                  ...(r.topics.length ? [["mute_topic", "静音当前方向"]] : []),
                ].map(([k, label]) => (
                  <button
                    key={k}
                    className="link"
                    onClick={() =>
                      act(async () => {
                        await api("recommendations/feedback", "POST", {
                          work_id: r.work.id,
                          scope,
                          choice: k,
                          topic: r.topics[0],
                        });
                        refresh();
                      })
                    }
                  >
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>
          )}
        />
      ) : (
        <Empty title={t("暂无推荐条目")}>
          {t("先导入文献，或通过问题检索寻找候选资料。")}
        </Empty>
      )}
    </section>
  );
}
export function Author({ obj, act, refresh, open }: any) {
  const [info] = useLoad(() => api("authors/" + obj.id), [obj.id, obj.rev]),
    [q, Q] = useState(obj.title),
    [cands, C] = useState<Row[]>([]),
    [id, I] = useState(""),
    [claimed, W] = useState<string[]>([]),
    [show, S] = useState(false),
    [busy, B] = useState(false);
  if (!info) return null;
  return (
    <section className="card padded">
      <div className="section-head">
        <h2>{t("作者档案")}</h2>
        <Chip>{obj.data.confirmed ? t("已核验") : t("待消歧")}</Chip>
        <Button onClick={() => S(true)}>
          <UserRoundCheck size={14} />
          {t("核对身份")}
        </Button>
      </div>
      <p>
        {t("作者标识")}
        {obj.data.confirmed_identity || obj.data.identity}
      </p>
      <p>
        {t("合作者")}
        {Object.values(info.coauthors).join("、") || "—"}
      </p>
      <h3>{t("署名作品")}</h3>
      <Rows scope={"authored:" + obj.id} rows={info.works} open={open} />
      {show && (
        <Modal title={t("核对身份与本人作品")} close={() => S(false)}>
          <div className="search-form">
            <input value={q} onChange={(e) => Q(e.target.value)} />
            <Button
              disabled={busy}
              onClick={() =>
                act(async () => {
                  B(true);
                  try {
                    C(await api("authors/lookup?q=" + encodeURIComponent(q)));
                  } finally {
                    B(false);
                  }
                })
              }
            >
              {t("找 INSPIRE 候选")}
            </Button>
          </div>
          {cands.map((c) => (
            <button
              key={c.inspire}
              className="hit"
              onClick={() => I("INSPIRE:" + c.inspire)}
            >
              {c.name} · {c.inspire} · {c.affiliations?.join("；")}
            </button>
          ))}
          <Field name={t("已核对的 INSPIRE ID 或 ORCID")}>
            <input value={id} onChange={(e) => I(e.target.value)} />
          </Field>
          <h3>{t("选择确属本人的作品")}</h3>
          <ResourceCollection
            scope={"author-claims:" + obj.id}
            rows={info.works}
            local
            open={open}
            onSelect={(rs) => W(rs.map((r) => r.id))}
            render={(r) => <span><WorkTitle text={r.title} /></span>}
          />
          <Button
            primary
            disabled={!id.trim()}
            onClick={() =>
              act(async () => {
                await api("authors/confirm", "POST", {
                  person: obj.id,
                  identity: id,
                  rev: obj.rev,
                  works: claimed,
                  confirmed: true,
                });
                S(false);
                refresh();
              })
            }
          >
            {t("确认所选身份与作品")}
          </Button>
        </Modal>
      )}
    </section>
  );
}
export function Collection({ obj, act, refresh, open }: any) {
  const [rows] = useLoad(
    () => api("collections/" + obj.id + "/works"),
    [obj.id, obj.rev],
    [],
  );
  const [query, Q] = useState(obj.data.query || "");
  return (
    <section className="card padded">
      <h2>{t("分组成员")}</h2>
      <Field name={t("智能分组查询")}>
        <input
          value={query}
          onChange={(e) => Q(e.target.value)}
          placeholder={t("留空使用手动成员")}
        />
      </Field>
      <Button
        onClick={() =>
          act(async () => {
            await api("objects/" + obj.id, "PATCH", {
              rev: obj.rev,
              data: { query },
            });
            refresh();
          })
        }
      >
        {t("保存查询")}
      </Button>
      <Rows scope={"collection:" + obj.id} rows={rows} open={open} />
    </section>
  );
}
