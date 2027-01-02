import * as errors from "./errors";
import * as calWebhook from "../webhooks/cal/route";
import * as roomsWebhook from "../webhooks/rooms/route";
import * as firefliesWebhook from "../webhooks/fireflies/route";
import * as granolaWebhook from "../webhooks/granola/route";
import * as githubWebhook from "../webhooks/github/route";
import * as linearWebhook from "../webhooks/linear/route";
import * as cloudEnvironment from "./cloud-environment";
import * as codexCredential from "./codex-credential";
import * as connections from "./connections";
import * as githubCallback from "./github-callback";
import * as githubInstall from "./github-install";
import * as googleCallback from "./google-callback";
import * as googleConnect from "./google-connect";
import * as googleDriveFolders from "./google-drive-folders";
import * as health from "./health";
import * as mePrivacy from "./me-privacy";
import * as onboarding from "./onboarding";
import * as onboardingState from "./onboarding-state";
import * as organizations from "./organizations";
import * as userTools from "./user-tools";
import * as push from "./push";
import * as rooms from "./rooms";
import * as runs from "./runs";
import * as sandboxCallback from "./sandbox-callback";
import * as sessionProjects from "./session-projects";
import * as sessionsIngest from "./sessions-ingest";
import * as sessionsLive from "./sessions-live";
import { VIEW as sessionView } from "./sessions-view";
import * as sessionsLiveApprovals from "./sessions-live-approvals";
import * as sessionsLiveAttachments from "./sessions-live-attachments";
import * as sessionsLiveInputs from "./sessions-live-inputs";
import * as sessionsLiveSeed from "./sessions-live-seed";
import * as sessionsLiveTitle from "./sessions-live-title";
import * as sessionsIngestErrors from "./sessions-ingest-errors";
import * as sessionsSearch from "./sessions-search";
import * as sessionTokens from "./session-tokens";
import * as sessionTokensRotate from "./session-tokens-rotate";
import * as sessionTokensRevoke from "./session-tokens-revoke";
import * as sessions from "./sessions";
import * as routines from "./routines";
import * as routineOptions from "./routine-options";
import * as sourceItems from "./source-items";
import * as synthesisRuns from "./synthesis-runs";
import * as runDetail from "./run-detail";
import * as whoami from "./whoami";
import * as homeSession from "./home-session";
import { wakingHome } from "../draft-agent/runtime/wake";
import * as workspaceMeetings from "./workspace-meetings";
import * as workspaceModelProvider from "./workspace-model-provider";
import * as waitlist from "./waitlist";
import * as workspaceContextExport from "./workspace-context-export";
import * as invites from "../auth/invite-routes";
import * as links from "../auth/link-routes";
import * as connectRequests from "./connect-requests";
import { OPTIONS, withCors } from "../auth/with-cors";
import { AUTH_HANDLER, WELL_KNOWN_HANDLER } from "../auth/better-auth-routes";
import * as oauthConsentRedirect from "../auth/oauth-consent-redirect";
import * as mcp from "../mcp/route";

export const routes = {
  "/health": { GET: health.GET },
  "/whoami": { GET: withCors(whoami.GET), OPTIONS },
  "/waitlist": { POST: waitlist.POST },
  "/waitlist/profile": { POST: waitlist.PROFILE_POST },
  "/onboarding-complete": { POST: onboarding.POST, OPTIONS },
  "/onboarding/start": { POST: onboardingState.startPOST, OPTIONS },
  "/onboarding/current": { GET: onboardingState.currentGET, OPTIONS },
  "/onboarding/session": { GET: onboardingState.sessionGET, OPTIONS },
  "/onboarding/:id": { GET: onboardingState.statusGET, OPTIONS },
  "/onboarding/:id/resume": { POST: onboardingState.resumePOST, OPTIONS },
  "/onboarding/:id/cancel": { POST: onboardingState.cancelPOST, OPTIONS },
  "/organizations": { POST: withCors(organizations.POST), OPTIONS },
  "/me/privacy": { PATCH: withCors(mePrivacy.PATCH), OPTIONS },
  "/me/push-settings": { GET: withCors(push.SETTINGS), PATCH: withCors(push.SETTINGS_UPDATE), OPTIONS },
  "/me/devices": { POST: withCors(push.DEVICE_REGISTER), OPTIONS },
  "/me/devices/remove": { POST: withCors(push.DEVICE_REMOVE), OPTIONS },
  "/workspaces/:id/cloud-environment": { GET: withCors(cloudEnvironment.GET), PATCH: withCors(cloudEnvironment.PATCH), OPTIONS },
  "/workspaces/:id/cloud-environment/secrets/:name": { GET: withCors(cloudEnvironment.secretGET), POST: withCors(cloudEnvironment.secretPOST), DELETE: withCors(cloudEnvironment.secretDELETE), OPTIONS },
  "/workspaces/:id/tools": { GET: withCors(userTools.toolsGET), OPTIONS },
  "/workspaces/:id/tools/:name": { POST: withCors(userTools.toolPOST), OPTIONS },
  "/context-exports/:token": { GET: workspaceContextExport.redeemGET },
  "/workspaces/:id/connections": { GET: withCors(connections.GET), POST: withCors(connections.POST), OPTIONS },
  "/workspaces/:id/home/session": { GET: withCors(homeSession.GET), OPTIONS },
  "/workspaces/:id/home/models": { GET: withCors(homeSession.MODELS), OPTIONS },
  "/workspaces/:id/meetings-visibility": { GET: withCors(workspaceMeetings.GET), PUT: withCors(workspaceMeetings.PUT), OPTIONS },
  "/workspaces/:id/model-provider": { GET: withCors(workspaceModelProvider.GET), PUT: withCors(workspaceModelProvider.PUT), OPTIONS },
  "/workspaces/:id/codex-credential": { GET: withCors(codexCredential.GET), PUT: withCors(codexCredential.PUT), OPTIONS },
  "/workspaces/:id/connections/:provider": { PATCH: withCors(connections.PATCH), DELETE: withCors(connections.DELETE), OPTIONS },
  "/workspaces/:id/connections/:provider/channels": { GET: withCors(connections.CHANNELS_GET), POST: withCors(connections.CHANNELS_POST), OPTIONS },
  "/workspaces/:id/synthesis-runs": { GET: withCors(synthesisRuns.GET), POST: withCors(synthesisRuns.POST), OPTIONS },
  "/workspaces/:id/runs/:runId": { GET: withCors(runDetail.GET), OPTIONS },
  "/workspaces/:id/runs/:runId/transcript": { GET: withCors(runDetail.TRANSCRIPT), OPTIONS },
  "/workspaces/:id/schedules": { GET: withCors(routines.GET), POST: withCors(routines.POST), OPTIONS },
  "/workspaces/:id/routine-repositories": { GET: withCors(routineOptions.GET), OPTIONS },
  "/workspaces/:id/github-branches": { GET: withCors(routineOptions.BRANCHES), OPTIONS },
  "/workspaces/:id/schedules/:taskId": { PATCH: withCors(routines.PATCH), DELETE: withCors(routines.DELETE), OPTIONS },
  "/workspaces/:id/schedules/:taskId/runs": { GET: withCors(routines.RUNS), OPTIONS },
  "/workspaces/:id/schedules/:taskId/run": { POST: withCors(routines.RUN), OPTIONS },
  "/workspaces/:id/source-items": { POST: sourceItems.POST },
  "/workspaces/:id/github/install-sessions": { POST: withCors(githubInstall.createPOST), OPTIONS },
  "/workspaces/:id/github/install-sessions/:code": { GET: withCors(githubInstall.pollGET), OPTIONS },
  "/workspaces/github/callback": { GET: githubCallback.GET, POST: githubCallback.POST },
  "/workspaces/:id/google/connect-sessions": { POST: withCors(googleConnect.createPOST), OPTIONS },
  "/workspaces/:id/google/connect-sessions/:code": { GET: withCors(googleConnect.pollGET), OPTIONS },
  "/workspaces/google/callback": { GET: googleCallback.GET },
  "/workspaces/:id/google/drive-folders": { GET: withCors(googleDriveFolders.GET), POST: withCors(googleDriveFolders.POST), OPTIONS },
  "/workspaces/:id/google/drive-folders/options": { GET: withCors(googleDriveFolders.FOLDER_OPTIONS_GET), OPTIONS },
  "/workspaces/:id/google/drive-folders/:folderId": { DELETE: withCors(googleDriveFolders.DELETE), OPTIONS },
  "/workspaces/:id/sessions/tokens": { POST: sessionTokens.POST },
  "/workspaces/:id/sessions/tokens/:credentialId": { DELETE: sessionTokens.DELETE },
  "/workspaces/:id/sessions": { GET: sessions.GET },
  "/workspaces/:id/sessions/projects": { GET: withCors(sessionProjects.GET), OPTIONS },
  "/workspaces/:id/sessions/search": { GET: sessionsSearch.GET },
  "/workspaces/:id/sessions/:sessionId": { GET: sessions.READ },
  "/workspaces/:id/rooms": { GET: withCors(rooms.LIST), POST: withCors(rooms.CREATE), OPTIONS },
  "/workspaces/:id/rooms/read": { POST: withCors(rooms.READ), OPTIONS },
  "/workspaces/:id/rooms/webhooks": { GET: withCors(rooms.WEBHOOKS), POST: withCors(rooms.WEBHOOK_CREATE), OPTIONS },
  "/workspaces/:id/rooms/webhooks/:webhookId/revoke": { POST: withCors(rooms.WEBHOOK_REVOKE), OPTIONS },
  "/workspaces/:id/rooms/file-urls": { POST: withCors(rooms.FILE_URLS), OPTIONS },
  "/workspaces/:id/rooms/:roomId": { GET: withCors(rooms.GET), OPTIONS },
  "/workspaces/:id/rooms/:roomId/notify-level": { PATCH: withCors(rooms.NOTIFY_LEVEL), OPTIONS },
  "/workspaces/:id/rooms/:roomId/messages": { GET: withCors(rooms.MESSAGES), POST: withCors(rooms.POST), OPTIONS },
  "/workspaces/:id/rooms/:roomId/messages/:messageId": { PATCH: withCors(rooms.EDIT), OPTIONS },
  "/workspaces/:id/rooms/:roomId/messages/:messageId/reactions": { POST: withCors(rooms.REACT), OPTIONS },
  "/workspaces/:id/rooms/:roomId/messages/:messageId/replies": { GET: withCors(rooms.REPLIES), OPTIONS },
  "/workspaces/:id/rooms/:roomId/files": { POST: withCors(rooms.FILE_CREATE), OPTIONS },
  "/workspaces/:id/rooms/:roomId/files/:fileId/complete": { POST: withCors(rooms.FILE_COMPLETE), OPTIONS },
  "/live-session-titles/:sessionId": { GET: withCors(sessionsLiveTitle.TITLE), OPTIONS },
  "/workspaces/:id/live-sessions/cloud-harnesses": { GET: withCors(sessionsLive.CLOUD_HARNESSES), OPTIONS },
  "/workspaces/:id/live-sessions": { GET: withCors(sessionsLive.LIST), POST: withCors(sessionsLive.CREATE), OPTIONS },
  "/workspaces/:id/live-sessions/seed-upload": { POST: withCors(sessionsLiveSeed.SEED_UPLOAD), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId": { DELETE: withCors(sessionsLive.DELETE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/view": { GET: withCors(sessionView), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/seen": { POST: withCors(sessionsLive.SEEN), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/unread": { POST: withCors(sessionsLive.UNREAD), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/pin": { POST: withCors(sessionsLive.PIN), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/events": { GET: withCors(sessionsLive.EVENTS), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/lines": { POST: withCors(sessionsLive.LINES), OPTIONS },
  "/workspaces/:id/errors": { POST: withCors(errors.POST), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/heartbeat": { POST: withCors(sessionsLive.HEARTBEAT), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/end": { POST: withCors(sessionsLive.END), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/host/setup-failed": { POST: withCors(sessionsLive.HOST_SETUP_FAILED), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/host/sleep": { POST: withCors(sessionsLive.HOST_SLEEP), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/host/login": { POST: withCors(sessionsLive.HOST_LOGIN), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/reopen": { POST: withCors(sessionsLive.REOPEN), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/resume": { POST: withCors(sessionsLive.RESUME_CLOUD), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/raw": { POST: withCors(sessionsLive.RAW_UPLOAD_URLS), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/raw/download": { POST: withCors(sessionsLive.RAW_DOWNLOAD_URLS), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/raw/complete": { POST: withCors(sessionsLive.RAW_UPLOAD_COMPLETE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/attachments": { POST: withCors(sessionsLiveAttachments.ATTACHMENT_CREATE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/complete": { POST: withCors(sessionsLiveAttachments.ATTACHMENT_COMPLETE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/url": { GET: withCors(sessionsLiveAttachments.ATTACHMENT_URL), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/attachments/:attachmentId/failure": { POST: withCors(sessionsLiveAttachments.ATTACHMENT_FAILURE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/inputs": { GET: withCors(sessionsLiveInputs.INPUTS_LIST), POST: wakingHome(withCors(sessionsLiveInputs.INPUTS_CREATE)), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/inputs/pending": { GET: withCors(sessionsLiveInputs.INPUTS_PENDING), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/inputs/:inputId": { POST: wakingHome(withCors(sessionsLiveInputs.INPUT_ACTION)), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/inputs/:inputId/state": { POST: withCors(sessionsLiveInputs.INPUT_STATE), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/approvals/:requestId/decision": { POST: wakingHome(withCors(sessionsLiveApprovals.DECISION)), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/stop": { POST: wakingHome(withCors(sessionsLiveApprovals.STOP)), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/mode": { POST: wakingHome(withCors(sessionsLiveApprovals.MODE)), OPTIONS },
  "/workspaces/:id/live-sessions/:sessionId/host-events": { POST: withCors(sessionsLiveApprovals.HOST_EVENTS), OPTIONS },
  "/sessions/ingest": { POST: sessionsIngest.POST },
  "/sessions/ingest-errors": { POST: sessionsIngestErrors.POST },
  "/sessions/tokens/rotate": { POST: sessionTokensRotate.POST },
  "/sessions/tokens/revoke": { POST: sessionTokensRevoke.POST },
  "/invites/mine": { GET: withCors(invites.mineGET), OPTIONS },
  "/invites/:token": { GET: withCors(invites.resolveGET), OPTIONS },
  "/invites/:token/accept": { POST: withCors(invites.acceptPOST), OPTIONS },
  "/connect-requests/:token": { GET: withCors(connectRequests.GET), OPTIONS },
  "/connect-requests/:token/complete": { POST: withCors(connectRequests.completePOST), OPTIONS },
  "/link": { POST: links.createPOST },
  "/link/:code": { GET: links.pollGET },
  "/link/:code/info": { GET: withCors(links.infoGET), OPTIONS },
  "/link/:code/approve": { POST: withCors(links.approvePOST), OPTIONS },
  "/sandbox/callback": { POST: sandboxCallback.POST },
  // Run-scoped: a run proves itself with its own token, not a person's login.
  "/runs/:runId/tools": { GET: runs.toolsGET },
  "/runs/:runId/tools/:name": { POST: runs.toolPOST },
  "/runs/:runId/mcp": { GET: runs.mcpHandler, POST: runs.mcpHandler, DELETE: runs.mcpHandler },
  // Wildcard covers every Better Auth path under its "/api/auth" basePath
  // (oauth2/authorize, oauth2/token, oauth2/consent, our bridge endpoint, etc).
  // Better Auth emits no CORS headers itself, so the browser-called paths
  // under it (the bridge endpoint, oauth2/consent) need withCors here too.
  "/api/auth/*": { GET: withCors(AUTH_HANDLER), POST: withCors(AUTH_HANDLER), OPTIONS },
  // Top-level-navigation front for the POST-only /oauth2/consent — see
  // oauth-consent-redirect.ts for why the consent page can't call it via fetch.
  "/oauth2/consent-redirect": { GET: oauthConsentRedirect.GET },
  // RFC 9728/8414 discovery docs live at root, outside the basePath. Both
  // the bare path and the RFC 8414/9728 path-appended form (for the
  // "/api/auth" issuer and "/mcp" resource) are valid; Better Auth's handler
  // recognizes both itself, but Bun's router needs an explicit entry for each.
  "/.well-known/oauth-authorization-server": { GET: WELL_KNOWN_HANDLER },
  "/.well-known/oauth-authorization-server/api/auth": { GET: WELL_KNOWN_HANDLER },
  "/.well-known/openid-configuration": { GET: WELL_KNOWN_HANDLER },
  "/.well-known/openid-configuration/api/auth": { GET: WELL_KNOWN_HANDLER },
  "/.well-known/oauth-protected-resource": { GET: WELL_KNOWN_HANDLER },
  "/.well-known/oauth-protected-resource/mcp": { GET: WELL_KNOWN_HANDLER },
  "/mcp": { GET: mcp.GET, POST: mcp.POST, DELETE: mcp.DELETE },
  "/webhooks/fireflies/:connectionKey": { POST: firefliesWebhook.POST },
  "/webhooks/granola/:connectionKey": { POST: granolaWebhook.POST },
  "/webhooks/linear/:connectionKey": { POST: linearWebhook.POST },
  "/webhooks/github": { POST: githubWebhook.POST },
  "/webhooks/cal": { POST: calWebhook.POST },
  "/webhooks/rooms/:webhookId": { POST: roomsWebhook.POST },
};
