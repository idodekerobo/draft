import { validateSessionMessage } from "draft-core/live-sessions";
// SessionsView.tsx — live Claude Code sessions of the workspace

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isTestedVersion, type HarnessId } from "draft-core/harnesses";
import { harnessForModelProvider } from "draft-core/model-provider";
import { PendingSessionView, beginStartOperation, finishStartOperation, readStartOperation, saveStartOperation, sessionStartKey, usePendingStarts, useWarmSession, withPendingSessions, type PendingStart, type SessionStartOperation, type StartVariables, SessionStartScreen, acceptSessionStart, prefillSessionStart, prependToDraft, SessionView, SessionsLayout, type CloudSnapshotStartRequest, type CloudStartRequest, type LiveSession, type SessionMenuItem, readRecentFolders, rememberFolder, useLiveSessions, useQuery, useMutation, type HarnessProblem, type StartRequest, type StartResult } from "draft-shared-ui";
import { useAnalytics } from "../../analytics/AnalyticsContext";
import { CodexSetupPanel } from "../connections/CodexSetupPanel";
import { liveSessionsApi } from "../../liveSessionsApi";
import { sendFirstMessageWithFiles } from "../../send-first-message";
import { useWebAppUrl } from "../../hooks/useWebAppUrl";
import { useWorkspaceKey } from "../../DesktopQueryProvider";
import { useConnectedApps } from "../../hooks/useConnectedApps";
import { appVersionQueryOptions } from "../../queries";
import { events, rpc } from "../../rpc";
import type { SessionMcpStatusUpdate } from "../../../rpc/schema";

const loadAgentDefaults = (harness: string) => rpc.request.getAgentDefaults({ harness });
// Module-level so the start screen's effect does not run again on every render.
const cloudStart = {
  folderRemote: (folderPath: string) => rpc.request.folderGitRemote({ folderPath }).then(({ gitRemote }) => gitRemote),
  branches: (repo: string) => rpc.request.listGithubBranches({ repo }).then((found) => (found.branches && found.defaultBranch ? { defaultBranch: found.defaultBranch, branches: found.branches } : null)),
  folderSize: (folderPath: string) =>
    rpc.request.snapshotFolderSize({ folderPath }).then((size) => {
      if (!size.ok) throw new Error(size.error);
      return { bytes: size.bytes, fileCount: size.fileCount };
    }),
  envFiles: (folderPath: string) =>
    rpc.request.listSessionEnvFiles({ folderPath }).then((listing) => {
      if (!listing.ok) throw new Error(listing.error);
      return listing.files;
    }),
};
const REVEAL_LABEL = /Windows/i.test(navigator.userAgent) ? "Open in Explorer" : "Reveal in Finder";

/** The webview has no process.env, so a dev build is read from the app channel. */
function useDevOnlyVersionWarnings(): boolean {
  return useQuery(appVersionQueryOptions).data?.channel === "dev";
}

function SessionDetail({ sessionId, onOpenSession, justStarted, menuItems, notice, ending, onDeleted, onStartAgain }: {
  sessionId: string;
  onOpenSession: (id: string) => void;
  justStarted: boolean;
  onStartAgain: (session: LiveSession, text: string) => void;
  menuItems: (session: LiveSession) => SessionMenuItem[];
  notice: string | null;
  ending: boolean;
  onDeleted: () => void;
}) {
  const [mcp, setMcp] = useState<SessionMcpStatusUpdate | null>(null);
  const hosted = useHostedSessionIds();
  useEffect(() => {
    let active = true;
    const accept = (update: SessionMcpStatusUpdate) => {
      if (active && update.sessionId === sessionId) setMcp((current) => !current || update.revision >= current.revision ? update : current);
    };
    const unsubscribe = events.on("sessionMcpStatus", accept);
    void rpc.request.getSessionMcpStatus({ sessionId }).then(accept).catch(() => {});
    return () => { active = false; unsubscribe(); };
  }, [sessionId]);
  const toolsNotice = hosted.has(sessionId) && mcp?.status?.state === "unavailable"
    ? mcp.status.reason === "sign_in_required" ? "Sign in to Draft to restore Draft tools." : "Draft tools are unavailable. Coding can continue while Draft reconnects."
    : null;
  const { track } = useAnalytics();
  const webAppUrl = useWebAppUrl();
  const devOnlyVersionWarnings = useDevOnlyVersionWarnings();

  return (
    <SessionView
      api={liveSessionsApi}
      sessionId={sessionId}
      menuItems={menuItems}
      onDeleted={onDeleted}
      onStartAgain={onStartAgain}
      notice={notice}
      toolsNotice={ending ? "Ending session…" : toolsNotice}
      onOpenSession={onOpenSession}
      autoFocusComposer={justStarted}
      track={track}
      shareBaseUrl={webAppUrl}
      devOnly={devOnlyVersionWarnings}
      agentDefaults={loadAgentDefaults}
    />
  );
}

/** The ids of the live sessions that run on this computer, checked every few seconds. */
function useHostedSessionIds(): Set<string> {
  const [ids, setIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let cancelled = false;
    const check = () =>
      void rpc.request.getHostedLiveSessionIds().then((hosted) => {
        if (!cancelled) setIds(new Set(hosted));
      }).catch(() => {});
    check();
    const timer = setInterval(check, 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);
  return ids;
}

export function SessionsView({ initialSelectedId, onOpenConnections }: { initialSelectedId?: string; onOpenConnections?: () => void } = {}) {
  const devOnlyVersionWarnings = useDevOnlyVersionWarnings();
  const { apps } = useConnectedApps();
  const githubConnected = apps ? apps.integrations.github.connected : null;
  const workspaceKey = useWorkspaceKey();
  const startOptions = useQuery({ queryKey: ["ws", workspaceKey, "session-start-options"], queryFn: () => rpc.request.getSessionStartOptions() }).data;
  const cloudHarnesses = useQuery({ queryKey: ["cloud-session-harnesses"], queryFn: () => rpc.request.getCloudSessionHarnesses(), staleTime: 60_000 }).data?.harnesses as HarnessId[] | undefined;
  const cloud = useMemo(() => ({ ...cloudStart, githubConnected, onConnectGithub: onOpenConnections, harnesses: cloudHarnesses }), [githubConnected, onOpenConnections, cloudHarnesses]);
  const startScope = `${workspaceKey}:${startOptions?.userId ?? "unresolved"}`;

  // The workspace's lab decides which harness a new session starts with. A failed read leaves Claude, the default.
  const modelProvider = useQuery({ queryKey: ["model-provider", workspaceKey], queryFn: () => rpc.request.getModelProvider(), staleTime: 5 * 60_000 });
  const { track } = useAnalytics();
  const { sessions, refetch, isPending, isError } = useLiveSessions(liveSessionsApi, workspaceKey);
  const selectedSessionKey = `draft.sessions.selected.${workspaceKey}`;
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    if (initialSelectedId) return initialSelectedId;
    try { return window.sessionStorage.getItem(selectedSessionKey); } catch { return null; }
  });
  useEffect(() => {
    try {
      if (selectedId) window.sessionStorage.setItem(selectedSessionKey, selectedId);
      else window.sessionStorage.removeItem(selectedSessionKey);
    } catch {}
  }, [selectedId, selectedSessionKey]);
  const [startedId, setStartedId] = useState<string | null>(null);
  // A start finishes in the background: it opens the new session only if the person is still on the start screen.
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const openIfStillStarting = (id: string) => { if (selectedRef.current === null) setSelectedId(id); };
  const warmSession = useWarmSession(liveSessionsApi);
  const hostedIds = useHostedSessionIds();
  const [notice, setNotice] = useState<string | null>(null);
  const [ending, setEnding] = useState<Map<string, number>>(() => new Map());

  useEffect(() => {
    if (ending.size === 0) return;
    const timer = setInterval(() => { void refetch(); }, 2_000);
    return () => clearInterval(timer);
  }, [ending.size, refetch]);
  useEffect(() => {
    if (ending.size === 0) return;
    const completed = sessions.filter((session) => session.status === "ended" && ending.has(session.id));
    if (completed.length) setEnding((current) => {
      const next = new Map(current);
      for (const session of completed) next.delete(session.id);
      return next;
    });
  }, [sessions, ending]);
  useEffect(() => {
    if (ending.size === 0) return;
    const timer = setInterval(() => {
      const expired = [...ending].filter(([, started]) => Date.now() - started >= 60_000);
      if (!expired.length) return;
      setEnding((current) => {
        const next = new Map(current);
        for (const [id, started] of expired) if (next.get(id) === started) next.delete(id);
        return next;
      });
      setNotice("Could not confirm the session ended. Check its status and try again if needed.");
    }, 2_000);
    return () => clearInterval(timer);
  }, [ending]);

  const menuItems = useCallback(
    (session: LiveSession): SessionMenuItem[] => {
      if (!hostedIds.has(session.id) || session.status === "ended" || ending.has(session.id)) return [];
      const run = (request: () => Promise<{ ok: true } | { ok: false; error: string }>) => async () => {
        setNotice(null);
        const result = await request();
        if (!result.ok) setNotice(result.error);
      };
      return [
        { label: REVEAL_LABEL, onSelect: run(() => rpc.request.revealLiveSessionFolder({ sessionId: session.id })) },
        { label: "Open in Terminal", onSelect: run(() => rpc.request.openLiveSessionInTerminal({ sessionId: session.id })) },
        { label: "End session", closeOnConfirm: true, onSelect: async () => {
          setNotice(null);
          setEnding((current) => new Map(current).set(session.id, Date.now()));
          try {
            const result = await rpc.request.endLiveSession({ sessionId: session.id });
            if (!result.ok) throw new Error(result.error);
            void refetch();
          } catch (error) {
            setEnding((current) => { const next = new Map(current); next.delete(session.id); return next; });
            setNotice(error instanceof Error ? error.message : "Could not end the session.");
            void refetch();
          }
        }, confirm: "End this session? Claude exits and nobody can send to it again." },
      ];
    },
    [hostedIds, ending, refetch],
  );
  const onDeleted = useCallback(
    (id: string) => {
      void refetch();
      setSelectedId((current) => (current === id ? null : current));
    },
    [refetch],
  );
  const [recentFolders, setRecentFolders] = useState(() => readRecentFolders(window.localStorage));

  const [availability, setAvailability] = useState<Partial<Record<string, HarnessProblem>>>({});
  const loadAvailability = useCallback(() => {
    void rpc.request.getAvailableHarnesses().then(({ harnesses }) => {
      const next: Partial<Record<string, HarnessProblem>> = {};
      for (const harness of harnesses) {
        if (!harness.installed) next[harness.name] = "missing";
        else if (harness.auth === "signed_out") next[harness.name] = "signed_out";
        else if (isTestedVersion(harness.name, harness.version) === false) next[harness.name] = "untested_version";
      }
      setAvailability(next);
    }).catch(() => {});
  }, []);
  useEffect(loadAvailability, [loadAvailability]);

  async function browse(): Promise<string | null> {
    return (await rpc.request.selectSetupFolder()).folderPath;
  }

  /** A repository is sent as it is. A folder is packed and uploaded first, and the start names the upload it made. */
  async function startCloud(request: CloudStartRequest | CloudSnapshotStartRequest, operation: SessionStartOperation, progress?: (step: string) => void, deferFirstMessage = false): Promise<{ ok: true; sessionId: string } | { ok: false; error: string; detail?: string }> {
    const common = { firstMessage: request.text, ...(deferFirstMessage ? { deferFirstMessage: true } : {}), startRequestId: operation.id, runtime: "cloud" as const, harness: request.harness, model: request.model, effort: request.effort, ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}), ...(request.approvalMode ? { approvalMode: request.approvalMode } : {}), network: request.network };
    if (request.source === "repo") {
      if (!request.gitRemote) return rpc.request.startLiveSession({ ...common, seed: { kind: "empty" as const } });
      return rpc.request.startLiveSession({ ...common, seed: { kind: "repo" as const, gitRemote: request.gitRemote, branch: request.branch } });
    }
    progress?.("Copying folder…");
    const upload = operation.snapshot ? { ok: true as const, ...operation.snapshot } : await rpc.request.uploadSessionSnapshot({ folderPath: request.folderPath, includeEnvFiles: request.includeEnvFiles });
    if (!upload.ok) return { ok: false, error: upload.error, ...(upload.detail ? { detail: upload.detail } : {}) };
    operation.snapshot = { sessionId: upload.sessionId, storageKey: upload.storageKey, folderName: upload.folderName };
    operation.id = upload.sessionId;
    saveStartOperation(startScope, operation, window.sessionStorage);
    progress?.("Starting…");
    return rpc.request.startLiveSession({
      ...common,
      startRequestId: operation.id,
      seed: { kind: "snapshot" as const, sessionId: upload.sessionId, storageKey: upload.storageKey, folderName: upload.folderName },
    });
  }

  async function performStart(operation: SessionStartOperation, request: StartRequest, progress?: (step: string) => void, files: File[] = []): Promise<StartResult & { sessionId?: string }> {
    const { harness, model, effort } = request;
    if (files.length > 0 && !operation.deferred) {
      operation.deferred = true;
      operation.firstInputId = crypto.randomUUID();
      saveStartOperation(startScope, operation, window.sessionStorage);
    }
    let result: Awaited<ReturnType<typeof startCloud>> | Awaited<ReturnType<typeof rpc.request.startLiveSession>>;
    try {
      result = request.runtime === "cloud"
      ? await startCloud(request, operation, progress, operation.deferred === true)
      : await rpc.request.startLiveSession({ firstMessage: request.text, ...(operation.deferred ? { deferFirstMessage: true } : {}), startRequestId: operation.id, harness, folderPath: request.folderPath, model, effort, ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}), ...(request.approvalMode ? { approvalMode: request.approvalMode } : {}) });
    } catch {
      finishStartOperation(startScope, operation, false, window.sessionStorage);
      return { ok: false, error: "Could not confirm whether the session started. Retry with the same message and settings.", retryRequest: operation.request };
    }
    if (!result.ok) {
      if ("sessionId" in result && typeof result.sessionId === "string") {
        operation.sessionId = result.sessionId;
        saveStartOperation(`${startScope}:${result.sessionId}`, operation, window.sessionStorage);
        openIfStillStarting(result.sessionId);
        setNotice("The session could not start. Your message is retained; choose New session to try again.");
      }
      const resolved = !["start_failed", "start_outcome_unknown"].includes(result.error) && !result.error.includes("confirm");
      finishStartOperation(startScope, operation, resolved, window.sessionStorage);
      await refetch();
      return { ...result, retryRequest: readStartOperation(startScope, window.sessionStorage)?.request };
    }
    operation.sessionId = result.sessionId;
    saveStartOperation(`${startScope}:${result.sessionId}`, operation, window.sessionStorage);
    finishStartOperation(startScope, operation, true, window.sessionStorage);

    if (operation.deferred) {
      // The session was made without its first message, because files can only be uploaded to a session that exists.
      // A retry has no files left, so it sends the text alone.
      const sent = await sendFirstMessageWithFiles(result.sessionId, request.text, files, {
        upload: (id, file) => liveSessionsApi.uploadAttachment!(id, file),
        send: (id, text, clientInputId, attachmentIds) => liveSessionsApi.sendMessage(id, text, clientInputId, attachmentIds),
      }, () => operation.firstInputId ?? crypto.randomUUID());
      if (!sent.ok) {
        prependToDraft(result.sessionId, [request.text]);
        setNotice("The session started, but your files could not be sent. Add them in the message box and send again.");
      }
    }

    track("session_started", { live_session_id: result.sessionId, harness, model: model ?? "default", effort: effort ?? "default", runtime: request.runtime ?? "local" });
    if (request.runtime !== "cloud") setRecentFolders(rememberFolder(window.localStorage, request.folderPath));
    // The pending view stays up until this returns, so the session view opens with its data already loaded.
    await Promise.all([refetch(), warmSession(result.sessionId)]);
    setStartedId(result.sessionId);
    openIfStillStarting(result.sessionId);
    return { ok: true };
  }

  // A failed start stays in the mutation cache until it is retried or dismissed, so it must outlive this view.
  const startMutation = useMutation({
    mutationKey: sessionStartKey(workspaceKey),
    mutationFn: ({ operation, request, progress, files }: StartVariables & { operation: SessionStartOperation; progress?: (step: string) => void }) => performStart(operation, request, progress, files),
    retry: false,
    gcTime: Infinity,
  });
  const { pending, dismiss } = usePendingStarts(workspaceKey);
  const start = async (request: StartRequest, progress?: (step: string) => void, files?: File[]): Promise<StartResult> => {
    if (!startOptions) return { ok: false, error: "Session settings are still loading. Try again shortly." };
    const valid = validateSessionMessage(request.text);
    if (!valid.ok) return { ok: false, error: valid.error };
    let operation: SessionStartOperation;
    try { operation = beginStartOperation(startScope, request, window.sessionStorage); }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : "Could not start.", retryRequest: readStartOperation(startScope, window.sessionStorage)?.request }; }
    // A folder upload names the session itself, so that start keeps its progress on the start screen.
    const id = request.runtime === "cloud" && request.source === "snapshot" ? null : operation.id;
    const result = startMutation.mutateAsync({ id, operation, request, progress, files, startedAt: new Date().toISOString() });
    if (id) {
      acceptSessionStart(request, files);
      setSelectedId(id);
    }
    return result.finally(() => finishStartOperation(startScope, operation, false, window.sessionStorage));
  };
  const retryPending = (failed: PendingStart) => {
    dismiss(failed.id);
    setSelectedId(null);
    void start(failed.request, undefined, failed.files);
  };
  const editPending = (failed: PendingStart) => {
    dismiss(failed.id);
    saveStartOperation(startScope, null, window.sessionStorage);
    prefillSessionStart(failed.request);
    setSelectedId(null);
  };
  const selectedPending = pending.find((item) => item.id === selectedId);
  const startAgain = (session: LiveSession, text: string) => {
    const saved = readStartOperation(`${startScope}:${session.id}`, window.sessionStorage);
    if (saved) prefillSessionStart({ ...saved.request, text: text || saved.request.text });
    else if (session.execution_target === "host") prefillSessionStart({ harness: session.harness === "codex" ? "codex" : "claude", folderPath: "", text, model: session.model ?? null, effort: session.reasoning_effort ?? null });
    else prefillSessionStart({ runtime: "cloud", harness: "claude", source: "snapshot", folderPath: "", includeEnvFiles: [], text, model: session.model ?? null, effort: session.reasoning_effort ?? null, network: "restricted" });
    saveStartOperation(startScope, null, window.sessionStorage);
    setNotice(null);
    setSelectedId(null);
  };


  return (
    <SessionsLayout
      sessions={withPendingSessions(sessions, pending)}
      endingSessionIds={new Set(ending.keys())}
      loading={isPending}
      failed={isError}
      selectedId={selectedId}
      onSelect={setSelectedId}
      onNew={() => setSelectedId(null)}
      api={liveSessionsApi}
      menuItems={menuItems}
      onDeleted={onDeleted}
      resizable
    >
      {selectedPending ? <PendingSessionView start={selectedPending} onRetry={() => retryPending(selectedPending)} onEdit={() => editPending(selectedPending)} /> : selectedId ? <SessionDetail onStartAgain={startAgain} key={selectedId} sessionId={selectedId} onOpenSession={setSelectedId} justStarted={selectedId === startedId} menuItems={menuItems} notice={notice} ending={ending.has(selectedId)} onDeleted={() => onDeleted(selectedId)} /> : <SessionStartScreen canAttach defaultHarness={harnessForModelProvider(modelProvider.data?.provider)} devOnly={devOnlyVersionWarnings} agentDefaults={loadAgentDefaults} availability={availability} renderSetup={(harness) => (harness === "codex" ? <CodexSetupPanel onStatusChange={loadAvailability} /> : null)} recentFolders={recentFolders} onBrowse={browse} onStart={start} onDiscardStart={() => saveStartOperation(startScope, null, window.sessionStorage)} cloud={cloud} />}
    </SessionsLayout>
  );
}
