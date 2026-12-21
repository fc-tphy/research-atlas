import { Settings2 } from "lucide-react";
import { ColumnFields } from "./CatalogTable";
import { Button, Field, Modal } from "./shared";
import { t } from "./locale";

const presets: Record<string, Record<string, string>> = {
  all: {},
  no_file: { smart: "no_file" },
  favorite: { smart: "favorite" },
};

export function CatalogViewOptions({
  close,
  filter,
  setFilter,
  saveSmart,
  recursive,
  setRecursive,
  columns,
  density,
  setDensity,
  sort,
  setSort,
}: any) {
  const preset =
    Object.keys(presets).find(
      (key) => JSON.stringify(presets[key]) === JSON.stringify(filter),
    ) || "custom";
  return (
    <Modal title={t("显示选项")} close={close}>
      <div className="catalog-view-options">
        <div className="catalog-view-basics">
          <Field name={t("显示文献")}>
            <select
              value={preset}
              aria-label={t("显示文献")}
              onChange={(e) => setFilter(presets[e.target.value] || {})}
            >
              {[
                ["all", "全部文献"],
                ["no_file", "无全文"],
                ["favorite", "收藏"],
              ].map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
              {preset === "custom" && (
                <option value="custom">{t("已有筛选")}</option>
              )}
            </select>
          </Field>
          <Field name={t("行密度")}>
            <select
              value={density}
              aria-label={t("行密度")}
              onChange={(e) => setDensity(e.target.value)}
            >
              {[
                ["compact", "紧凑"],
                ["standard", "标准"],
                ["spacious", "宽松"],
              ].map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </select>
          </Field>
          <Field name={t("排序")}>
            <select
              value={sort}
              aria-label={t("排序")}
              onChange={(e) => setSort(e.target.value)}
            >
              {[
                ["updated", "最近更新"],
                ["position", "目录次序"],
                ["title", "题名"],
                ["author", "作者"],
                ["year", "年份"],
              ].map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
              {!["updated", "position", "title", "author", "year"].includes(
                sort,
              ) && <option value={sort}>{t("当前列排序")}</option>}
            </select>
          </Field>
          <label className="catalog-scope-toggle">
            <input
              type="checkbox"
              checked={recursive}
              onChange={(e) => setRecursive(e.target.checked)}
            />
            <span>{t("包含下级目录")}</span>
          </label>
        </div>
        <details className="catalog-columns-disclosure">
          <summary>
            <Settings2 size={14} aria-hidden="true" />
            {t("显示列与宽度")}
          </summary>
          <ColumnFields
            {...columns}
            density={density}
            setDensity={setDensity}
            showDensity={false}
          />
        </details>
        <div className="catalog-view-footer">
          <Button onClick={saveSmart}>{t("保存智能目录")}</Button>
          {Object.keys(filter).length > 0 && (
            <Button onClick={() => setFilter({})}>{t("清除筛选")}</Button>
          )}
          <Button primary onClick={close}>
            {t("完成")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
