import { Brand, FlowSkeleton, PageSkeleton, mainNavItems } from "draft-shared-ui";

/** The app frame while the server reads who is signed in. Navigation labels are already known, so they show. */
export function AppShellSkeleton({ path }: { path: string }) {
  if (path.startsWith("/welcome") || path.startsWith("/connect/")) {
    return <FlowSkeleton label="Loading page" />;
  }
  return (
    <div className="ui-shell">
      <nav className="ui-shell__nav" aria-label="Main">
        <span className="ui-wordmark"><Brand /></span>
        <ul>
          {mainNavItems().map((item) => <li key={item.id}><span className="ui-shell__link">{item.label}</span></li>)}
        </ul>
      </nav>
      <main className="ui-shell__main"><PageSkeleton /></main>
    </div>
  );
}
