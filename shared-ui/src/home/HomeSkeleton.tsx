/** The Needs you panel while it first loads: its title and three rows. */
export function NeedsYouSkeleton() {
  return (
    <section className="ui-home-panel" aria-busy="true">
      <header className="ui-home-panel__header"><h2 className="ui-home-panel__title">Needs you</h2></header>
      <div className="ui-home-panel__skeleton" role="status" aria-label="Loading what needs you">
        {["72%", "54%", "63%"].map((width) => <span key={width} className="ui-skeleton ui-skeleton--line" style={{ width }} />)}
      </div>
    </section>
  );
}

/** Home before the app knows who is signed in. */
export function HomeSkeleton() {
  return (
    <div className="ui-home">
      <h1 className="ui-page__title">Home</h1>
      <div className="ui-home__panel ui-home__panel--needs"><NeedsYouSkeleton /></div>
    </div>
  );
}
