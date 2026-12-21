import { onDemand } from "./onDemand";
import React from "react";
import type { useProjectCatalog } from "./ProjectCatalog";
import { Quote } from "lucide-react";
import { tr } from "./writingUtils";
import type { Row } from "./shared";

const Reader = onDemand(() =>
  import("./ResearchFiles").then((m) => ({ default: m.ResearchPaper })),
  () => null,
);

export function WritingPaper({
  catalog,
  paper,
  slot,
  active,
  close,
  cite,
  onFile,
  ask,
  onError,
}: {
  catalog: ReturnType<typeof useProjectCatalog>;
  paper: Row;
  slot: string;
  active: boolean;
  close?: () => void;
  cite: (row: Row) => void;
  onFile: (file: any) => void;
  ask: (clip: any) => void;
  onError: (error: string) => void;
}) {
  return (
    <div className="wa-linked-reader">
      <React.Suspense fallback={null}>
        <Reader
          key={paper.id}
          closePane={close}
          bar={{
            title: paper.title,
            actions: (
              <button
                type="button"
                className="wa-reader-cite"
                title={tr("Insert citation", "插入引用")}
                aria-label={tr("Insert citation", "插入引用")}
                onClick={() => cite(paper)}
              >
                <Quote size={14} />
              </button>
            ),
          }}
          prefix={"literature/project-folders/" + catalog.owner}
          pid={catalog.owner}
          library={catalog.attached?.library}
          slot={slot}
          work={paper.id}
          active={active}
          onFile={onFile}
          ask={ask}
          refresh={catalog.changed}
          onError={onError}
        />
      </React.Suspense>
    </div>
  );
}
