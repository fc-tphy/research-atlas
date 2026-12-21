import React, { useEffect, useState } from "react";
import { AppearanceProvider } from "./appearance";
import { api, auth, Busy, ErrorLine, Row } from "./shared";
import { applyLanguage, t } from "./locale";
import ResearchAccessPanel, { moduleLocationData } from "./ResearchAccessPanel";

const noop = () => {};

export default function ResearchAccessWindow({
  project,
  folder,
}: {
  project: string;
  folder: string;
}) {
  const [app, setApp] = useState<Row | null>(null);
  const [data, setData] = useState<Row | null>(null);
  const [error, setError] = useState("");
  const prefix = "research-space/" + encodeURIComponent(project);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const boot = await api("bootstrap", "GET", undefined, controller.signal);
      auth(boot.token);
      applyLanguage(boot.preferences.language);
      setApp(boot);
      const current = project.startsWith("@") ? moduleLocationData(project) : await api(prefix, "GET", undefined, controller.signal);
      if (current.folder_key !== folder)
        throw new Error(t("课题文件夹已切换，请重新打开"));
      document.title = t("AI 文件权限") + " · " + current.project.title;
      setData(current);
    }
    load().catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [prefix, folder]);
  if (error) return <ErrorLine text={error} />;
  if (!app || !data) return <Busy />;
  return (
    <AppearanceProvider
      library={app.library_id}
      preferences={app.preferences}
      onError={setError}
    >
      <main className="rs-desk rs-access-window">
        <ResearchAccessPanel
          {...{ prefix, data }}
          initial=""
          detached
          changed={noop}
          close={() => {
            if (window.opener) window.close();
            else location.replace(location.pathname + (project.startsWith("@") ? "#" + project.slice(1).split(":")[0] : "#research"));
          }}
        />
      </main>
    </AppearanceProvider>
  );
}
