import { IdleCache } from "./idleCache";
import { api, Row } from "./shared";
import { t } from "./locale";

// Only interface copy is localized. Provider labels and wire values are opaque.
export const effortLabel = (value: string, model?: Row) =>
  value ? model?.effort_labels?.[value] || value : t("自动选择");

export interface ChatQuote {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export interface ChatDraft {
  text?: string;
  mode?: string;
  connection?: string;
  backend?: "codex" | "api";
  model?: string;
  effort?: string;
  files?: string[];
  themeRedraw?: boolean;
  themePicker?: boolean;
  themeSamples?: Record<string, string[]>;
  originals?: Row[];
  clips?: Row[];
  clip?: Row; // drafts saved before 1.6.84
  pins?: string[];
  full?: Row;
  selection?: Row;
  quotes?: ChatQuote[];
}
interface Entry {
  value: ChatDraft;
  rev: number;
  dirty: boolean;
  pending: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
}
const entries = new IdleCache<Entry>(12, (item) => !item.dirty);
export const retainDraft = (key: string) => entries.retain(key);

export function forgetDraft(key: string) {
  clearTimeout(entries.get(key)?.timer);
  entries.delete(key);
  try {
    localStorage.removeItem(key);
  } catch {}
}

function store(key: string, item: Entry) {
  if (entries.get(key) !== item) return;
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        value: item.value,
        rev: item.rev,
        dirty: item.dirty,
      }),
    );
  } catch {
    // A large local draft may exceed browser storage. The server copy remains authoritative.
    try {
      localStorage.removeItem(key);
    } catch {}
  }
}
export function draftEntry(key: string, server: Row) {
  const known = entries.get(key);
  if (known && (known.dirty || known.rev >= server.rev)) return known;
  let cached: any;
  try {
    cached = JSON.parse(localStorage.getItem(key) || "null");
  } catch {}
  const item: Entry = {
    value: cached?.dirty ? cached.value : server.draft,
    rev: cached?.dirty ? cached.rev : server.rev,
    dirty: !!cached?.dirty,
    pending: Promise.resolve(),
  };
  entries.set(key, item);
  return item;
}
export function flushDraft(
  key: string,
  url: string,
  error: (message: string) => void,
) {
  const item = entries.get(key);
  if (!item) return;
  clearTimeout(item.timer);
  item.pending = item.pending
    .then(async () => {
      if (entries.get(key) !== item || !item.dirty) return;
      const value = item.value;
      const result = await api(url, "PATCH", {
        draft: value,
        rev: item.rev,
      });
      item.rev = result.rev;
      if (item.value === value) item.dirty = false;
      store(key, item);
    })
    .catch((e) => {
      if (entries.get(key) === item) error(e.message);
    });
  return item.pending;
}
export function saveDraft(
  key: string,
  url: string,
  value: ChatDraft,
  error: (message: string) => void,
) {
  const item = entries.get(key);
  if (!item) return;
  item.value = value;
  item.dirty = true;
  store(key, item);
  clearTimeout(item.timer);
  item.timer = setTimeout(() => flushDraft(key, url, error), 320);
}

export async function resolveDraft(
  key: string,
  url: string,
  keepLocal: boolean,
) {
  const entry = entries.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  await entry.pending;
  const remote = await api(url);
  if (!keepLocal) {
    entry.rev = remote.rev;
    entry.value = remote.draft;
    entry.dirty = false;
    store(key, entry);
    return entry.value;
  }
  const value = entry.value;
  const saved = await api(url, "PATCH", {
    draft: value,
    rev: remote.rev,
  });
  entry.rev = saved.rev;
  entry.dirty = entry.value !== value;
  store(key, entry);
  return entry.value;
}
