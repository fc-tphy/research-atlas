import { t } from "./locale";
import React, { useState } from "react";
import {
  Check,
  Columns3,
  FlaskConical,
  FunctionSquare,
  Plus,
} from "lucide-react";
import { api, Button, Chip, Field, L, Modal, Row, useLoad } from "./shared";
const comparisonFields = [
  ["object", "研究对象"],
  ["model", "模型"],
  ["variables", "变量定义"],
  ["assumptions", "假设"],
  ["approximation", "近似"],
  ["boundary", "边界条件"],
  ["parameters", "参数范围"],
  ["conclusion", "结论"],
  ["validation", "检查方式"],
];
export function Comparison({ obj, act, refresh, open }: any) {
  const [add, A] = useState(false),
    [values, V] = useState<Row>({}),
    [anchors] = useLoad(() => api("anchors"), [], []);
  const rows = obj.data.rows || [];
  return (
    <section className="card padded">
      <div className="section-head">
        <h2>{t("证据比较")}</h2>
        <Button
          onClick={() => {
            V({});
            A(true);
          }}
        >
          <Plus size={14} />
          {t("加入来源")}
        </Button>
      </div>
      <div className="matrix-wrap">
        <table className="matrix">
          <thead>
            <tr>
              <th>{t("比较项")}</th>
              {rows.map((r, i) => (
                <th key={i}>{r.title}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {comparisonFields.map(([key, title]) => (
              <tr key={key}>
                <th>{t(title)}</th>
                {rows.map((r, i) => (
                  <td key={i}>{r[key] || t("未知")}</td>
                ))}
              </tr>
            ))}
            <tr>
              <th>{t("原文依据")}</th>
              {rows.map((r, i) => (
                <td key={i}>
                  {r.anchor ? (
                    <button
                      className="link"
                      onClick={() => open({ id: r.anchor, kind: "anchor" })}
                    >
                      {t("返回原页")}
                    </button>
                  ) : (
                    t("待定位")
                  )}
                </td>
              ))}
            </tr>
          </tbody>
        </table>
      </div>
      {add && (
        <Modal title={t("加入比较材料")} close={() => A(false)}>
          <Field name={t("材料名称")}>
            <input
              value={values.title || ""}
              onChange={(e) => V({ ...values, title: e.target.value })}
            />
          </Field>
          {comparisonFields.map(([key, title]) => (
            <Field key={key} name={title}>
              <input
                value={values[key] || ""}
                onChange={(e) => V({ ...values, [key]: e.target.value })}
              />
            </Field>
          ))}
          <Field name={t("来源")}>
            <select
              value={values.anchor || ""}
              onChange={(e) => V({ ...values, anchor: e.target.value })}
            >
              <option value="">{t("尚未定位")}</option>
              {anchors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </select>
          </Field>
          <Button
            primary
            disabled={!values.title}
            onClick={() =>
              act(async () => {
                await api("research/" + obj.id + "/comparison", "POST", {
                  rev: obj.rev,
                  row: values,
                });
                A(false);
                refresh();
              })
            }
          >
            {t("保存比较")}
          </Button>
        </Modal>
      )}
    </section>
  );
}
export function Equation({ obj, act, refresh }: any) {
  const [show, S] = useState(false),
    [v, V] = useState<Row>({});
  const fields = [
    ["original_latex", "原公式转录"],
    ["corrected_latex", "用户校正 LaTeX"],
    ["number", "公式编号"],
    ["symbols", "符号与定义域"],
    ["units", "单位制"],
    ["conventions", "符号与归一化约定"],
    ["assumptions", "假设与适用条件"],
    ["verification", "核验记录"],
  ];
  return (
    <section className="card padded">
      <div className="section-head">
        <h2>{t("公式与约定")}</h2>
        <Button
          onClick={() => {
            V(obj.data.equation || {});
            S(true);
          }}
        >
          {t("编辑公式卡")}
        </Button>
      </div>
      <div className="kv">
        {fields.map(([k, label]) => (
          <React.Fragment key={k}>
            <span>{t(label)}</span>
            <b>{obj.data.equation?.[k] || "—"}</b>
          </React.Fragment>
        ))}
      </div>
      {show && (
        <Modal title={t("公式卡")} close={() => S(false)}>
          {fields.map(([k, label]) => (
            <Field name={label} key={k}>
              <input
                value={v[k] || ""}
                onChange={(e) => V({ ...v, [k]: e.target.value })}
              />
            </Field>
          ))}
          <Field name={t("核验类型")}>
            <select
              value={v.verification_type || ""}
              onChange={(e) => V({ ...v, verification_type: e.target.value })}
            >
              <option value="">{t("待核对")}</option>
              <option>{t("代数检查")}</option>
              <option>{t("数值抽样")}</option>
              <option>{t("用户证明核验")}</option>
            </select>
          </Field>
          <Button
            primary
            onClick={() =>
              act(async () => {
                await api("objects/" + obj.id, "PATCH", {
                  rev: obj.rev,
                  data: { equation: v },
                });
                S(false);
                refresh();
              })
            }
          >
            {t("保存")}
          </Button>
        </Modal>
      )}
    </section>
  );
}
export function Outcome({ obj, act, refresh, create }: any) {
  const [score, S] = useState(obj.data.mastery || "unknown"),
    [body, B] = useState(""),
    [source, F] = useState("self");
  return (
    <section className="card padded">
      <h2>{t("掌握证据")}</h2>
      <Field name={t("作答或自评依据")}>
        <textarea value={body} onChange={(e) => B(e.target.value)} />
      </Field>
      <div className="pair">
        <Field name={t("证据来源")}>
          <select value={source} onChange={(e) => F(e.target.value)}>
            <option value="self">{t("自评")}</option>
            <option value="exercise">{t("练习作答")}</option>
            <option value="independent_derivation">{t("独立推导")}</option>
          </select>
        </Field>
        <Field name={t("掌握情况")}>
          <select value={score} onChange={(e) => S(e.target.value)}>
            {[
              "unknown",
              "learning",
              "can_explain",
              "can_derive",
              "can_apply",
            ].map((s, i) => (
              <option value={s} key={s}>
                {t(["未知", "学习中", "能解释", "能推导", "能应用"][i])}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Button
        disabled={!body}
        onClick={() =>
          act(async () => {
            await api("learning/" + obj.id + "/assessment", "POST", {
              rev: obj.rev,
              mastery: score,
              body,
              source,
            });
            B("");
            refresh();
          })
        }
      >
        {t("保存证据与自评")}
      </Button>
    </section>
  );
}
