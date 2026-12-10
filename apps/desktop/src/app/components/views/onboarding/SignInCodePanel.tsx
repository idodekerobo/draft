/** Shown while the browser waits for the person to type this code on the approval page. */
export function SignInCodePanel({ confirmCode, onCancel }: { confirmCode: string | null; onCancel: () => void }) {
  return (
    <div className="ui-signin-code" role="status">
      {confirmCode ? (
        <>
          <p className="ui-flow__subtitle">Type this code on the page that opened in your browser.</p>
          <p className="ui-signin-code__value" aria-label={`Sign-in code ${confirmCode.split("").join(" ")}`}>{confirmCode}</p>
          <p className="ui-flow__note">Only approve a sign-in you started yourself.</p>
        </>
      ) : (
        <p className="ui-flow__subtitle">Finish signing in in your browser.</p>
      )}
      <button type="button" className="ui-link" onClick={onCancel}>Cancel and start over</button>
    </div>
  );
}
