import { useCallback, useEffect, useRef, useState } from "react";
import { api, Row } from "./shared";

const changed = "atlas-connections";
const channel =
  typeof BroadcastChannel === "function" ? new BroadcastChannel(changed) : null;
channel?.addEventListener("message", () =>
  window.dispatchEvent(new Event(changed)),
);

export function notifyConnections() {
  window.dispatchEvent(new Event(changed));
  channel?.postMessage("reload");
}

export function openModelSettings() {
  location.hash = "models";
}

export function useConnections(workspace = "", enabled = true) {
  const [data, setData] = useState<Row>({ items: [], selected: "" });
  const [error, fail] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let version = 0;
    const load = () => {
      const id = ++version;
      api("chat/connections?workspace=" + encodeURIComponent(workspace))
        .then((result) => {
          if (id === version) {
            setData(result);
            setLoading(false);
            fail("");
          }
        })
        .catch((e) => {
          if (id === version) {
            setLoading(false);
            fail(e.message);
          }
        });
    };
    load();
    window.addEventListener(changed, load);
    return () => {
      ++version;
      window.removeEventListener(changed, load);
    };
  }, [workspace, enabled]);
  return {
    data,
    setData,
    loading,
    error,
    available: data.items.filter((c: Row) => c.available) as Row[],
  };
}

const empty = {
  items: [] as Row[],
  candidates: [] as Row[],
  checked_at: 0,
  default: "",
  effort: "",
  fresh: false,
};
type ReadMode = "cached" | "open" | "refresh";

// Mounting a panel reads only Atlas. Opening a picker revalidates its list
// against the library. Only stale entries or an explicit refresh need the provider.
export function useModelCatalog(
  connection: string,
  workspace = "",
  manage = false,
) {
  const query = new URLSearchParams({
    connection,
    workspace,
    manage: String(manage),
  }).toString();
  const [state, setState] = useState({
    query,
    data: empty,
    loading: !!connection,
    error: "",
  });
  const sequence = useRef(0);
  const load = useCallback(
    async (mode: ReadMode) => {
      const id = ++sequence.current;
      if (!connection) return;
      if (mode !== "cached") {
        setState((prev) => ({ ...prev, loading: true, error: "" }));
      }
      const params =
        mode === "cached"
          ? "&cached_only=true"
          : mode === "refresh"
            ? "&refresh=true"
            : "";
      try {
        const result = await api("chat/models?" + query + params);
        if (id !== sequence.current) return;
        const selected =
          result.default || result.items.find((m: Row) => m.default)?.id || "";
        setState({
          query,
          data: { ...result, default: selected },
          loading: false,
          error: "",
        });
        if (mode === "refresh") notifyConnections();
      } catch (e) {
        if (id !== sequence.current) return;
        setState((prev) => ({ ...prev, loading: false, error: e.message }));
      }
    },
    [query, connection],
  );
  useEffect(() => {
    const sync = () => {
      void load("cached");
    };
    setState({ query, data: empty, loading: !!connection, error: "" });
    sync();
    window.addEventListener(changed, sync);
    return () => {
      ++sequence.current;
      window.removeEventListener(changed, sync);
    };
  }, [query, load]);
  const data = state.query === query ? state.data : empty;
  return {
    ...data,
    loading: state.query === query ? state.loading : !!connection,
    error: state.query === query ? state.error : "",
    open: () => load("open"),
    refresh: () => load("refresh"),
  };
}
