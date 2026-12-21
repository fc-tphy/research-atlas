import { t } from "./locale";
import React, { useState } from "react";
import {
  api,
  asBase64,
  Button,
  ErrorLine,
  Field,
  L,
  Modal,
  Row,
} from "./shared";
export function CreateForm({
  kind,
  root,
  obj,
  close,
  done,
  templates,
  act,
}: any) {
  const [type, setType] = useState(kind),
    [title, N] = useState(""),
    [body, B] = useState(""),
    [extra, X] = useState(""),
    [entry, S] = useState("main.tex"),
    [engine, G] = useState("pdflatex"),
    [files, F] = useState<File[]>([]),
    [source, V] = useState("self"),
    [template, M] = useState(""),
    [busy, P] = useState(false),
    [error, E] = useState("");
  const formTypes =
    kind === "researchRecord"
      ? [
          "question",
          "intent",
          "hypothesis",
          "task",
          "result",
          "decision",
          "contribution",
          "comparison",
          "convention",
          "note",
          "citation_need",
        ]
      : kind === "learningRecord"
        ? [
            "unit",
            "outcome",
            "understanding",
            "exercise",
            "learning_evidence",
            "feedback",
            "note",
            "equation",
            "concept",
          ]
        : null;
  const actual = formTypes && type === kind ? formTypes[0] : type;
  async function submit(e) {
    e.preventDefault();
    P(true);
    E("");
    try {
      let rec;
      const targets = obj ? [obj.id] : root ? [root.id] : [];
      if (["note", "understanding", "equation", "concept"].includes(actual))
        rec = await api("notes", "POST", {
          title,
          kind: actual,
          body,
          template,
          targets,
          data: extra ? { conditions: extra } : {},
        });
      else if (actual === "manuscript") {
        let tree: any = undefined;
        if (files.length) {
          tree = {};
          const folder = files[0].webkitRelativePath?.split("/")[0];
          for (const f of files) {
            const n = f.webkitRelativePath
              ? f.webkitRelativePath.slice(folder.length + 1)
              : f.name;
            if (
              !/\.(md|tex|bib|bbl|txt|cls|sty|csv|bst|pdf|png|jpg|jpeg|eps)$/i.test(
                n,
              ) ||
              n.split("/").some((x) => x.startsWith("."))
            )
              continue;
            tree[n] = { base64: await asBase64(f) };
          }
        }
        rec = await api("manuscripts", "POST", {
          title,
          entry,
          engine,
          files: tree,
        });
      } else {
        const attrs: any = { body, conditions: extra };
        if (["project", "course", "intent"].includes(actual)) attrs.goal = body;
        if (actual === "contribution") attrs.human_confirmed = true;
        if (actual === "learning_evidence") attrs.source = source;
        rec = await api("objects", "POST", {
          kind: actual,
          title,
          data: attrs,
          targets: ["project", "course"].includes(actual) ? [] : targets,
          scope: root?.id,
          relation:
            actual === "learning_evidence"
              ? "assesses"
              : actual === "result" && obj?.kind === "question"
                ? "addresses"
                : "belongs_to",
        });
      }
      done(rec);
    } catch (e) {
      E(e.message);
    } finally {
      P(false);
    }
  }
  return (
    <Modal
      title={t("新建{kind}", {
        kind: (formTypes ? t("记录") : L(kind)).toLocaleLowerCase(),
      })}
      close={close}
    >
      <form onSubmit={submit}>
        <ErrorLine text={error} />
        {formTypes && (
          <Field name={t("记录类型")}>
            <select value={actual} onChange={(e) => setType(e.target.value)}>
              {formTypes.map((k) => (
                <option key={k} value={k}>
                  {L(k)}
                </option>
              ))}
            </select>
          </Field>
        )}
        <Field name={t("名称")}>
          <input
            autoFocus
            required
            value={title}
            onChange={(e) => N(e.target.value)}
          />
        </Field>
        {actual === "manuscript" ? (
          <>
            <Field name={t("导入已有工程（可选）")}>
              <input
                type="file"
                multiple
                {...{ webkitdirectory: "" }}
                onChange={(e) => F(Array.from(e.target.files || []))}
              />
            </Field>
            <div className="pair">
              <Field name={t("主文件")}>
                <input value={entry} onChange={(e) => S(e.target.value)} />
              </Field>
              <Field name={t("编译引擎")}>
                <select value={engine} onChange={(e) => G(e.target.value)}>
                  {["pdflatex", "xelatex", "lualatex"].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </Field>
            </div>
          </>
        ) : (
          <>
            {actual === "note" && (
              <Field name={t("笔记模板")}>
                <select
                  value={template}
                  onChange={(e) => {
                    M(e.target.value);
                    B(
                      (templates[e.target.value] || "").replace(
                        /^## (.+)$/gm,
                        (_, heading) => "## " + t(heading),
                      ),
                    );
                  }}
                >
                  <option value="">{t("空白")}</option>
                  {Object.keys(templates).map((k) => (
                    <option key={k} value={k}>
                      {t(k)}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field
              name={
                ["project", "course", "intent"].includes(actual)
                  ? t("目标与下一步")
                  : actual === "understanding"
                    ? t("我自己的理解")
                    : t("内容与依据")
              }
            >
              <textarea
                rows={5}
                value={body}
                onChange={(e) => B(e.target.value)}
              />
            </Field>
            {[
              "result",
              "comparison",
              "equation",
              "hypothesis",
              "convention",
              "contribution",
            ].includes(actual) && (
              <Field name={t("条件、记号与局限")}>
                <textarea value={extra} onChange={(e) => X(e.target.value)} />
              </Field>
            )}
            {actual === "learning_evidence" && (
              <Field name={t("评估来源")}>
                <select value={source} onChange={(e) => V(e.target.value)}>
                  <option value="self">{t("本人自评")}</option>
                  <option value="exercise">{t("练习作答")}</option>
                  <option value="independent_derivation">
                    {t("独立推导")}
                  </option>
                </select>
              </Field>
            )}
          </>
        )}
        <div className="form-foot">
          <Button onClick={close}>{t("取消")}</Button>
          <Button primary type="submit" disabled={busy}>
            {t("保存")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
export function LinkForm({ obj, close, act, refresh }: any) {
  const [rows, R] = useState<Row[]>([]),
    [target, T] = useState(""),
    [rel, K] = useState("reused_in"),
    [reason, S] = useState(""),
    [anchor, A] = useState(""),
    [q, Q] = useState("");
  React.useEffect(() => {
    api("objects?limit=1000").then(R);
  }, []);
  const rels = [
    "reused_in",
    "belongs_to",
    "supports",
    "limits",
    "challenges",
    "addresses",
    "derived_from",
    "references",
    "teaches",
    "assesses",
    "requires_for_learning",
    "historically_influenced_by",
    "uses_method",
    "uses_convention",
  ];
  return (
    <Modal title={t("关联与跨区交接")} close={close}>
      <Field name={t("查找目标")}>
        <input
          value={q}
          onChange={(e) => Q(e.target.value)}
          placeholder={t("按名称查找")}
        />
      </Field>
      <Field name={t("目标对象")}>
        <select value={target} onChange={(e) => T(e.target.value)}>
          <option value="">{t("选择目标")}</option>
          {rows
            .filter(
              (r) =>
                r.id !== obj.id &&
                r.title.toLowerCase().includes(q.toLowerCase()),
            )
            .map((r) => (
              <option key={r.id} value={r.id}>
                {L(r.kind)} · {r.title}
              </option>
            ))}
        </select>
      </Field>
      <Field name={t("关系")}>
        <select value={rel} onChange={(e) => K(e.target.value)}>
          {rels.map((r) => (
            <option key={r} value={r}>
              {L(r)}
            </option>
          ))}
        </select>
      </Field>
      <Field name={t("用途、结论与适用条件")}>
        <textarea value={reason} onChange={(e) => S(e.target.value)} />
      </Field>
      <Field name={t("来源锚点")}>
        <select value={anchor} onChange={(e) => A(e.target.value)}>
          <option value="">{t("未指定")}</option>
          {rows
            .filter((r) => r.kind === "anchor")
            .map((r) => (
              <option key={r.id} value={r.id}>
                {r.title}
              </option>
            ))}
        </select>
      </Field>
      <Button
        primary
        disabled={!target}
        onClick={() =>
          act(async () => {
            await api("relations", "POST", {
              source: obj.id,
              target,
              kind: rel,
              scope: target,
              data: {
                purpose: reason,
                evidence_anchor_ids: anchor ? [anchor] : [],
              },
            });
            close();
            refresh();
          })
        }
      >
        {t("保存双向关联")}
      </Button>
    </Modal>
  );
}
