type Paper = {
  title?: string;
  authors?: string[];
  author_labels?: string[];
  year?: string | number;
  journal?: string;
  citekey?: string;
  remote?: string;
  ids?: { doi?: string; arxiv?: string };
};

// Selections can contain ID-only placeholders from another page of the table.
// Never silently omit a selected paper from a copied column.
export function referenceFormats(papers: Paper[]) {
  const all = (field: (p: Paper) => string | undefined) => {
    const values = papers.map(p => field(p)?.trim());
    return values.length && values.every(Boolean) ? values.join("\n") : "";
  };
  const doi = (p: Paper) => p.ids?.doi?.trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "");
  const arxiv = (p: Paper) => p.ids?.arxiv?.trim().replace(/^(?:arxiv:\s*|https?:\/\/arxiv\.org\/abs\/)/i, "");
  const key = all(p => p.citekey);
  return {
    title: all(p => p.title),
    citation: all(p => {
      const authors = p.author_labels?.length ? p.author_labels : p.authors;
      return p.title && (authors?.length || p.year || p.journal)
        ? [authors?.join("; "), p.year, p.title, p.journal].filter(Boolean).join(" · ")
        : "";
    }),
    doi: all(doi),
    doiUrl: all(p => doi(p) && "https://doi.org/" + doi(p)),
    arxivUrl: all(p => arxiv(p) && "https://arxiv.org/abs/" + arxiv(p)),
    url: all(p => /^https?:\/\//i.test(p.remote || "") ? p.remote : ""),
    key,
    latex: key ? "\\cite{" + key.split("\n").join(",") + "}" : "",
  };
}
