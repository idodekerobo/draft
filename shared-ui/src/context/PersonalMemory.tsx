"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { renderMarkdown } from "./markdown";
import { ContextSkeleton } from "./ContextSkeleton";
import { useDraftApi } from "../query/api";

export interface PersonalMemoryDocument { path: string; description: string; lastEditedBy: "person" | "agent"; updatedAt: string }

export function ContextScope({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const [scope, setScope] = useState<"team" | "personal">("team");
  useEffect(() => { try { setScope(localStorage.getItem(`draft.context.scope.${workspaceId}`) === "personal" ? "personal" : "team"); } catch { setScope("team"); } }, [workspaceId]);
  const choose = (next: "team" | "personal") => { setScope(next); try { localStorage.setItem(`draft.context.scope.${workspaceId}`, next); } catch {} };
  return <><div className="ui-context-scope" role="group" aria-label="Context scope"><button type="button" aria-pressed={scope === "team"} onClick={() => choose("team")}>Team</button><button type="button" aria-pressed={scope === "personal"} onClick={() => choose("personal")}>🔒 Personal</button></div>{scope === "personal" ? <PersonalMemory key={workspaceId} /> : children}</>;
}

export function PersonalMemory() {
  const api = useDraftApi();
  const [documents, setDocuments] = useState<PersonalMemoryDocument[] | null>(null);
  const [selected, setSelected] = useState<{ path: string; content: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setDocuments(await api.listPersonalMemory()); setError(null); } catch { setError("Could not load personal memory. Try again."); } }, [api.listPersonalMemory]);
  useEffect(() => { void load(); }, [load]);
  const read = async (path: string) => { try { setBusy(true); setSelected(await api.readPersonalMemory(path)); setError(null); } catch { setError("Could not read this document. Try again."); } finally { setBusy(false); } };
  const remove = async (path: string) => { if (!window.confirm(`Delete ${path}? This cannot be undone.`)) return; try { setBusy(true); await api.deletePersonalMemory(path); if (selected?.path === path) setSelected(null); await load(); } catch { setError("Could not delete this document. Try again."); } finally { setBusy(false); } };
  return <div className="ui-page ui-personal-memory"><h1 className="ui-page__title">🔒 Personal memory</h1><p className="ui-muted">Only you. Home sees this index. Edit by asking Home or your local agent.</p>{error && <p className="ui-error" role="alert">{error} <button className="ui-link" type="button" onClick={() => void load()}>Try again</button></p>}{documents === null && !error ? <ContextSkeleton /> : documents?.length === 0 ? <p>Nothing yet. Tell Home something to remember, or run <code>draft context import --scope personal &lt;folder&gt;</code>.</p> : <div className="ui-personal-memory__layout"><ul className="ui-personal-memory__list">{documents?.map(doc => <li key={doc.path}><button type="button" className={`ui-context__item${selected?.path === doc.path ? " ui-context__item--active" : ""}`} onClick={() => void read(doc.path)} disabled={busy}><strong>{doc.path}</strong><span>{doc.description}</span><small>by {doc.lastEditedBy === "person" ? "you" : "agent"}, {doc.updatedAt.slice(0, 10)}</small></button><button type="button" className="ui-link" disabled={busy} onClick={() => void remove(doc.path)} aria-label={`Delete ${doc.path}`}>Delete</button></li>)}</ul><article className="ui-context__doc">{selected ? <><h2>{selected.path}</h2><div className="ui-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(selected.content) }} /></> : <p className="ui-muted">Select a document to read it.</p>}</article></div>}</div>;
}
