import { Suspense } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { FlowShell, HydrationBoundary, dehydrate, makeQueryClient } from "draft-shared-ui";
import { AppShellSkeleton } from "@/components/AppShellSkeleton";
import { safeNext } from "@/lib/safe-redirect";
import { createOrgPath } from "@/lib/signup-source";
import { WebQueryProvider } from "@/lib/query-provider";
import { getServerAccessToken, getServerIdentity } from "@/lib/server-identity";
import { prefetchWorkspace } from "@/lib/server-prefetch";
import { WorkspaceProvider } from "@/lib/workspace";

async function redirectToLogin(): Promise<never> {
  const next = safeNext((await headers()).get("x-draft-path"));
  redirect(`/login?next=${encodeURIComponent(next)}`);
}

export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  // Reading the cookie is quick, so a signed-out visitor is redirected before anything renders.
  if (!(await getServerAccessToken())) await redirectToLogin();
  const path = (await headers()).get("x-draft-path") ?? "";
  return (
    <Suspense fallback={<AppShellSkeleton path={path} />}>
      <Workspace>{children}</Workspace>
    </Suspense>
  );
}

/** Waits for the identity and the first data, with the app frame already on screen. */
async function Workspace({ children }: { children: React.ReactNode }) {
  const result = await getServerIdentity();
  if (result.state === "signed_out") return redirectToLogin();
  if (result.state === "api_down") {
    return (
      <FlowShell>
        <h1>Draft is not responding</h1>
        <p>We could not load your workspace. Try again in a moment.</p>
        <a className="ui-btn ui-btn--primary" href="/">Try again</a>
      </FlowShell>
    );
  }
  const { identity } = result;
  if (!identity.organization_id) redirect(createOrgPath("direct"));
  if (!identity.workspace_id) {
    return (
      <FlowShell>
        <h1>Your team has no workspace yet</h1>
        <p>Ask your workspace admin to finish setting up your team.</p>
      </FlowShell>
    );
  }
  // One client per request; the browser gets this cache through HydrationBoundary.
  const queryClient = makeQueryClient();
  const token = await getServerAccessToken();
  if (token) await prefetchWorkspace(queryClient, identity.workspace_id, token);
  return (
    <WebQueryProvider workspaceId={identity.workspace_id}>
      <HydrationBoundary state={dehydrate(queryClient)}>
        <WorkspaceProvider identity={{ ...identity, workspace_id: identity.workspace_id }}>{children}</WorkspaceProvider>
      </HydrationBoundary>
    </WebQueryProvider>
  );
}
