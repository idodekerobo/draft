import { useMemo, useState } from "react";
import { BackButton, HomeView, SessionView, SkeletonRegion, SkeletonRows, lastActivityAt, sessionTitle, useLiveSessions } from "draft-shared-ui";
import { liveSessionsApi } from "../../liveSessionsApi";
import { rpc } from "../../rpc";
import { useWebAppUrl } from "../../hooks/useWebAppUrl";
import { useWorkspaceKey } from "../../DesktopQueryProvider";

interface HomeScreenProps {
  onOpenSession: (sessionId: string) => void;
  onNewSession: () => void;
  onViewSessions: () => void;
  onOpenConnections: () => void;
  onOpenRoutines: () => void;
  onOpenActivity: () => void;
}

function RecentSessions({ workspaceId, onOpenSession, onViewSessions }: Pick<HomeScreenProps, "onOpenSession" | "onViewSessions"> & { workspaceId: string }) {
  const { sessions, isPending, isError } = useLiveSessions(liveSessionsApi, workspaceId);
  const recent = sessions
    .toSorted((a, b) => Date.parse(lastActivityAt(b)) - Date.parse(lastActivityAt(a)))
    .slice(0, 3);

  return (
    <section className="ui-home-panel" aria-labelledby="recent-sessions-heading">
      <div className="ui-home-panel__header">
        <h2 id="recent-sessions-heading" className="ui-home-panel__title">Recent sessions</h2>
        <button type="button" className="ui-link" onClick={onViewSessions}>View all sessions <span aria-hidden="true">→</span></button>
      </div>
      {recent.length > 0 ? (
        <ul className="ui-rows ui-home-rows">
          {recent.map((session) => (
            <li key={session.id}>
              <button type="button" className="ui-shell__link home-session" onClick={() => onOpenSession(session.id)}>
                <span>{sessionTitle(session)}</span>
                <span aria-hidden="true">›</span>
              </button>
            </li>
          ))}
        </ul>
      ) : isPending ? (
        <SkeletonRegion label="Loading recent sessions"><SkeletonRows rows={3} /></SkeletonRegion>
      ) : (
        <p className={isError ? "ui-error" : "ui-muted"}>{isError ? "Could not load recent sessions." : "No sessions yet."}</p>
      )}
    </section>
  );
}

export function HomeScreen({ onOpenSession, onNewSession, onViewSessions, onOpenConnections, onOpenRoutines, onOpenActivity }: HomeScreenProps) {
  const workspaceId = useWorkspaceKey();
  const webAppUrl = useWebAppUrl();
  const [run, setRun] = useState<string | null>(null);
  const thread = useMemo(() => ({ api: liveSessionsApi, home: { loadSession: () => rpc.request.getHomeSession(), loadModels: () => rpc.request.getHomeModels() } }), []);
  if (run) return <SessionView api={liveSessionsApi} sessionId={run} shareBaseUrl={webAppUrl} back={<BackButton onClick={() => setRun(null)} />} />;
  return (
    <div className="activity">
      <div className="ui-page">
        <HomeView
          workspaceId={workspaceId}
          thread={thread}
          onOpenSession={onOpenSession}
          onOpenRun={setRun}
          onOpenConnections={onOpenConnections}
          onOpenRoutines={onOpenRoutines}
          onOpenActivity={onOpenActivity}
          headerAction={<button type="button" className="ui-btn ui-btn--primary" onClick={onNewSession}>New session</button>}
        >
          <RecentSessions workspaceId={workspaceId} onOpenSession={onOpenSession} onViewSessions={onViewSessions} />
        </HomeView>
      </div>
    </div>
  );
}
