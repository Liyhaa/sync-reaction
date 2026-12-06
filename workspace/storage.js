import { localSource } from "../adapters/local.js";
import { parseSource } from "../sources.js";

const KEY = "tongmu.workspace.v1";

export function readWorkspace() {
  return JSON.parse(localStorage.getItem(KEY) || "{}");
}

export function restoreSource(saved) {
  if (saved?.kind === "local" && /^[a-f0-9-]{36}$/.test(saved.id) && typeof saved.title === "string") {
    return localSource(saved.id, saved.title);
  }
  return parseSource(saved);
}

export function writeWorkspace(cards, { referenceId, focusId, layout, free, crop }) {
  localStorage.setItem(KEY, JSON.stringify({
    sources: cards.map(({ source }) => source.kind === "local"
      ? { kind: source.kind, id: source.id, title: source.title } : source.href),
    reference: cards.findIndex(card => card.id === referenceId),
    focus: cards.findIndex(card => card.id === focusId),
    layout, free, crop
  }));
}
