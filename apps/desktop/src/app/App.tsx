// App.tsx — root React component
//
// Owns:
//   - Status polling loop (getStatus RPC every 5s, for appState only)
//   - Active view state (sidebar navigation)
//
// Server data lives in the query cache; see hooks/ and queries.ts.

import { useState, useEffect, useRef, useCallback, startTransition } from "react";
import { HomeSkeleton, RoomsScreen, RoomsSidebar } from "draft-shared-ui";
import { rpc } from "./rpc";
import { useAnalytics } from "./analytics/AnalyticsContext";
import { useUserIdentity } from "./identity/UserIdentityContext";
import { StatusBar } from "./components/StatusBar";
import type { View } from "./types";
import { Sidebar } from "./components/Sidebar";
import { ContextViewer } from "./components/views/ContextViewer";
import { SettingsView } from "./components/views/SettingsView";
import { ActivityView } from "./components/views/ActivityView";
import { HomeScreen } from "./components/views/HomeScreen";
import { ConnectionsView } from "./components/views/ConnectionsView";
import { RoutinesView } from "./components/views/RoutinesView";
import { SessionsView } from "./components/views/SessionsView";
import { DesktopRoomsProvider } from "./components/views/RoomsView";
import { DesktopOnboarding } from "./components/views/onboarding/DesktopOnboarding";
import { FolderImportPrompt } from "./components/views/onboarding/FolderImportPrompt";
import { SupportPanel } from "./components/SupportPanel";
import { useCrispChat } from "./support/useCrispChat";
import { useAppUpdates, type Toast } from "./hooks/useAppUpdates";
import { useBootstrapPolling } from "./hooks/useBootstrapPolling";
import { useContextFiles } from "./hooks/useContextFiles";

// ── Polling interval ───────────────────────────────────────────────────────────
const STATUS_POLL_MS = 5_000;

// ── App ────────────────────────────────────────────────────────────────────────

export function App() {
  const [activityRoutineId, setActivityRoutineId] = useState<string | undefined>();
  const [requestedSessionId, setRequestedSessionId] = useState<string | null | undefined>();
  const [activeView, setActiveView]     = useState<View>("home");
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const activityVisited = useRef(false);
  if (activeView === "activity") activityVisited.current = true;
  // Latch: set true the instant onboarding's "Let's go" fires, so the main
  // app renders immediately instead of waiting on identityRefreshNeeded's
  // async round trip to land before identity.onboardingCompletedAt updates.
  const [justCompletedOnboarding, setJustCompletedOnboarding] = useState(false);
  const [syncToast, setSyncToast] = useState<Toast | null>(null);
  const [supportOpen, setSupportOpen]           = useState(false);
  const sawEmptyContextRef = useRef(false);
  const identity = useUserIdentity();
  const { workspaceId, hydrated: identityHydrated } = identity;
  const workspaceIdRef = useRef(workspaceId);
  const { messages: crispMessages, sendMessage: crispSend, isReady: crispReady } = useCrispChat();
  const { files: contextFiles, loading: contextLoading, settled: contextSettled, setFiles: setContextFiles, reloadFiles: reloadContextFiles } = useContextFiles();
  const updates = useAppUpdates();

  const { track } = useAnalytics();
  const hasLaunchedRef = useRef(false);

  useEffect(() => { workspaceIdRef.current = workspaceId; }, [workspaceId]);
  useEffect(() => { setSelectedRoomId(null); }, [workspaceId]);

  // ── Shared status fetch ────────────────────────────────────────────────────
  async function fetchStatus() {
    const s = await rpc.request.getStatus();
    if (!hasLaunchedRef.current) {
      hasLaunchedRef.current = true;
      track("app_launched", { user_state: s.appState.userState });
    }
  }

  // ── Status polling ─────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;

    async function poll() {
      try {
        if (!cancelled) await fetchStatus();
      } catch {
        // RPC not yet ready (app just launched) — stay in null/loading state
      }
    }

    void poll();
    const id = setInterval(() => void poll(), STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  const contextEmpty = contextSettled && contextFiles.length === 0;

  // Notify once when an empty workspace gets its first context. The query polls while empty.
  useEffect(() => {
    if (!contextSettled) return;
    if (contextEmpty) {
      sawEmptyContextRef.current = true;
      return;
    }
    if (sawEmptyContextRef.current) {
      sawEmptyContextRef.current = false;
      rpc.send.sendNotification({ title: "Your team's context is ready", subtitle: "", body: "Open Draft to read it." });
    }
  }, [contextSettled, contextEmpty]);

  useBootstrapPolling(workspaceIdRef, setContextFiles, setSyncToast);

  useEffect(() => {
    if (!syncToast) return;
    const id = setTimeout(() => setSyncToast(null), 5_000);
    return () => clearTimeout(id);
  }, [syncToast]);

  // A transition keeps the current view on screen if the next one has to wait.
  const handleNavigate = useCallback((view: View, sessionId?: string | null) => {
    setActivityRoutineId(undefined);
    startTransition(() => {
      setRequestedSessionId(sessionId);
      setActiveView(view);
    });
    track("view_navigated", { view });
  }, [track]);

  const openRoom = (roomId: string) => { handleNavigate("rooms"); setSelectedRoomId(roomId); };

  const openFeedback = useCallback(() => setSupportOpen(true), []);

  const settingsOpen = activeView === "settings";
  const showOnboarding = identityHydrated && !justCompletedOnboarding && (!identity.signedIn || !identity.onboardingCompletedAt);

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <DesktopRoomsProvider signedIn={identity.signedIn}>
      <div className="app">
        <StatusBar />

        <div className="layout">
          <Sidebar
            activeView={activeView}
            onNavigate={handleNavigate}
            onOpenFeedback={openFeedback}
          >
            {identityHydrated && !showOnboarding && <RoomsSidebar selectedId={activeView === "rooms" ? selectedRoomId : null} onSelect={openRoom} />}
          </Sidebar>

          <main className="content">
            {settingsOpen && !showOnboarding && (
              <SettingsView onOpenFeedback={openFeedback} onOpenConnections={() => handleNavigate("connections")} />
            )}
            {!identityHydrated && <div className="activity"><div className="ui-page"><HomeSkeleton /></div></div>}
            {showOnboarding && (
              <DesktopOnboarding
                files={contextFiles}
                loading={contextLoading}
                reloadFiles={reloadContextFiles}
                onComplete={async (destination) => {
                  setJustCompletedOnboarding(true);
                  await reloadContextFiles();
                  setActiveView(destination === "connections" ? "connections" : "home");
                }}
              />
            )}
            {identityHydrated && !showOnboarding && (
              <>
                {/* Onboarding was finished elsewhere (web) and nothing has been read yet. */}
                {contextEmpty && workspaceId && identity.onboardingCompletedAt && !justCompletedOnboarding && (
                  <FolderImportPrompt key={workspaceId} workspaceId={workspaceId} />
                )}
                {/* Stays mounted so the selected document and tree state survive tab changes. */}
                <div className="content__view" hidden={activeView !== "context"}>
                  <ContextViewer
                    key={workspaceId ?? "signed-out"}
                    files={contextFiles}
                    setFiles={setContextFiles}
                    reloadFiles={reloadContextFiles}
                    loading={contextLoading}
                  />
                </div>
                {activeView === "home" && (
                  <HomeScreen
                    onOpenSession={(id) => handleNavigate("sessions", id)}
                    onNewSession={() => handleNavigate("sessions", null)}
                    onViewSessions={() => handleNavigate("sessions")}
                    onOpenConnections={() => handleNavigate("connections")}
                    onOpenRoutines={() => handleNavigate("routines")}
                    onOpenActivity={() => handleNavigate("activity")}
                  />
                )}
                {activeView === "connections" && <ConnectionsView onBack={() => handleNavigate("settings")} />}
                {activityVisited.current && <div className="content__view" hidden={activeView !== "activity"}><ActivityView key={workspaceId ?? "signed-out"} onBack={() => handleNavigate("home")} onOpenRoutine={(id) => { handleNavigate("routines"); setActivityRoutineId(id); }} onFixInConnections={() => handleNavigate("connections")} /></div>}
                {activeView === "routines" && <RoutinesView initialOpenId={activityRoutineId} onReconnect={() => handleNavigate("connections")} />}
                {activeView === "rooms" && <RoomsScreen key={workspaceId} selectedId={selectedRoomId} onSelect={setSelectedRoomId} />}
                {activeView === "sessions" && <SessionsView initialSelectedId={requestedSessionId} onOpenConnections={() => handleNavigate("connections")} />}
              </>
            )}
          </main>
        </div>
        {updates.updateReady && updates.updateVersion && (
          <div className="update-pill" role="status">
            <span className="update-pill__text">New update available</span>
            <button
              className="update-pill__later"
              onClick={updates.dismissUpdatePill}
            >
              Later
            </button>
            <button
              className="update-pill__cta"
              onClick={() => void updates.applyUpdate()}
              disabled={updates.isApplyingUpdate}
            >
              {updates.isApplyingUpdate ? "Installing…" : "Install Now"}
            </button>
          </div>
        )}
        {updates.updateToast && (
          <div className={`toast toast--${updates.updateToast.type}`} role={updates.updateToast.type === "error" ? "alert" : "status"}>
            <span>{updates.updateToast.msg}</span>
            <button className="toast__dismiss" onClick={updates.dismissUpdateToast} aria-label="Dismiss">✕</button>
          </div>
        )}
        {syncToast && (
          <div className={`toast toast--${syncToast.type}`} role={syncToast.type === "error" ? "alert" : "status"}>
            <span>{syncToast.msg}</span>
            <button className="toast__dismiss" onClick={() => setSyncToast(null)} aria-label="Dismiss">✕</button>
          </div>
        )}
        <SupportPanel
          isOpen={supportOpen}
          onClose={() => setSupportOpen(false)}
          messages={crispMessages}
          sendMessage={crispSend}
          isReady={crispReady}
        />
      </div>
    </DesktopRoomsProvider>
  );
}
