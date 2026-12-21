import { type Row } from "./shared";
import { base } from "./writingUtils";
import { languageNames } from "./researchLanguages";

type Call = (op: string, fields?: Row) => Promise<Row>;
export type RemoteStorage = ReturnType<typeof memoryStorage>;
// Never put remote document contents into localStorage or the Atlas database.
export function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k),
    setItem: (k: string, s: string) => data.set(k, s),
    removeItem: (k: string) => data.delete(k),
    data,
  };
}
export function remoteDocuments(
  peer: Row,
  call: Call,
  storage: RemoteStorage,
  items: Row[],
  defaults: Row,
) {
  const runtime = (family: string, path?: string) =>
    defaults[JSON.stringify([path, family])] ||
    defaults[family] ||
    items.find((it) => it.family === family)?.path ||
    "";
  const catalog = (path: string) => {
    const effective: Row = {};
    for (const family of [...Object.keys(languageNames), "quarto", "jupyter"]) {
      const isJupyter = family === "jupyter";
      const key = isJupyter ? "python" : family;
      const exe = runtime(key, path);
      const selected =
        defaults[JSON.stringify([path, "spec"])] ?? defaults.spec;
      const spec = isJupyter && selected?.executable === exe ? selected : null;
      const match = items.find((it) => it.family === key && it.path === exe);
      const label = spec?.label || match?.label || base(exe);
      effective[family] = {
        id: exe,
        target: exe,
        label,
        available: !!exe,
        family,
        language: spec?.language || (isJupyter ? "python" : family),
        spec: spec?.name || "",
        kind: isJupyter ? (spec ? "kernel" : "python-kernel") : "program",
        venv: isJupyter
          ? exe.replace(/\/(?:bin|Scripts)\/[^/]+$/i, "")
          : undefined,
      };
    }
    return { effective, languages: { ...languageNames, jupyter: "Jupyter" } };
  };
  const media = (path: string) =>
    "/api/v1/remote/media?" + new URLSearchParams({ view: peer.view_id, path });
  const read = async (path: string) => {
    const name = base(path);
    let type = name.includes(".")
      ? name.slice(name.lastIndexOf(".")).toLowerCase()
      : "";
    if (type === ".wf") type = ".wl";
    const entry = {
      name,
      path,
      type,
      location: peer.root.replace(/\/$/, "") + "/" + path,
    };
    if (/\.(pdf|png|jpe?g|webp|gif|doc[xm]?|xls[xm]?|ppt[xm]?|od[stp]|rtf|key|pages|numbers|zip|7z|rar|tar|tgz|gz|bz2|xz|jar|whl|kmz|npy|npz|epub|heic|heif|psd|bmp|ico|icns|tiff?|avif|jp2|jfif|jpe|ppm|pgm|pbm|pnm|tga|mp[34]|m4[av]|mov|ogg|oga|ogv|aac|opus|flac|wav|webm|mkv)$/i.test(name)) return entry;
    const data = await call("read", { path, allow_preview: true });
    return { ...data, ...entry, stamp: data.revision };
  };
  const launch = (path: string, language: string, interactive: boolean) => {
    const env = catalog(path).effective[language];
    const wolfram = interactive && language === "wolfram";
    return {
      family: language === "jupyter" ? "python" : language,
      interactive,
      executable: wolfram ? runtime("python", path) : env?.target,
      spec: env?.spec,
      wolfram: wolfram ? env?.target : "",
    };
  };
  return {
    call,
    storage,
    catalog,
    media,
    view: peer.view_id,
    read,
    runtime,
    launch,
    save: async (file: Row, text: string) => {
      const { revision } = await call("save", {
        path: file.path,
        text,
        revision: file.revision,
      });
      return { ...file, text, revision, stamp: revision };
    },
    inspect: (path: string, kernel: string) => (action: string, p: Row) =>
      call("kernel", { ...p, path, kernel, action }),
  };
}
export type RemoteDocuments = ReturnType<typeof remoteDocuments>;
