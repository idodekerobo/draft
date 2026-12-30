import { FlowSkeleton, MainSidebar, PageSkeleton } from "draft-shared-ui";

/** The app frame while the server reads who is signed in. Navigation labels are already known, so they show. */
export function AppShellSkeleton({ path }: { path: string }) {
  if (path.startsWith("/welcome") || path.startsWith("/connect/")) {
    return <FlowSkeleton label="Loading page" />;
  }
  return (
    <div className="ui-shell">
      <MainSidebar activeView={path.split("/")[1]} renderLink={({ id, ...props }) => <a href={`/${id}`} {...props} />} />
      <main className="ui-shell__main"><PageSkeleton /></main>
    </div>
  );
}
