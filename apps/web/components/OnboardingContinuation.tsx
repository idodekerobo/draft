"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FlowShell } from "draft-shared-ui";
import type { OnboardingView } from "draft-core/onboarding";
import { ApiError } from "@/lib/api-error";
import { apiFetch } from "@/lib/api";

export function OnboardingContinuation({
  initial,
  signedIn,
}: {
  initial: OnboardingView | null;
  signedIn: boolean;
}) {
  const router = useRouter();
  const [view, setView] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  async function resume() {
    if (!view) return;
    setWorking(true);
    setError(null);
    try {
      setView(await apiFetch<OnboardingView>(`/onboarding/${view.setupId}/resume`, { method: "POST", body: JSON.stringify({}) }));
      router.refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.code : "Could not continue setup.");
    } finally {
      setWorking(false);
    }
  }

  if (!view) {
    return (
      <FlowShell>
        <h1>Set up Draft</h1>
        <p>The terminal is the easiest way to start. Run <code>draft onboarding start --help</code>, then open the link it prints.</p>
        {!signedIn ? <a className="ui-btn ui-btn--primary" href="/login?next=%2Fonboarding">Sign in</a> : null}
      </FlowShell>
    );
  }

  return (
    <FlowShell>
      <h1>Continue setup</h1>
      <p>This is the same setup as the terminal. Ready means the account and team are in place, not that a routine has already run.</p>
      {view.message ? <p>{view.message}</p> : null}
      <ul>
        {view.steps.map((step) => (
          <li key={step.id}>{step.id}: {step.state}{step.detail ? ` (${step.detail})` : ""}</li>
        ))}
      </ul>
      {view.nextAction?.command ? <p>Next command: <code>{view.nextAction.command}</code></p> : null}
      {signedIn && view.status !== "ready" ? (
        <button className="ui-btn ui-btn--primary" type="button" disabled={working} onClick={() => void resume()}>
          {working ? "Working…" : "Continue"}
        </button>
      ) : null}
      {view.code === "finished" || view.status === "ready" ? <a className="ui-btn ui-btn--primary" href="/welcome">Go to your workspace</a> : null}
      {error ? <p className="error">{error}</p> : null}
    </FlowShell>
  );
}
