"use client";

import { FormEvent, useId, useState } from "react";
import { usePostHog } from "posthog-js/react";
import { EVENTS } from "@/lib/analytics";
import { APP_URL } from "@/lib/config";
import { submitWaitlist } from "@/lib/waitlist";

const SIGNUP_URL = `${APP_URL}/signup?src=join`;

export default function WebSignup({ source }: { source: string }) {
  const ph = usePostHog();
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "submitting" | "error">("idle");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setState("submitting");
    try {
      await submitWaitlist(email, source);
      ph?.capture(EVENTS.WAITLIST_SUBMITTED, { source });
      // After the #, so the address never reaches a server log.
      window.location.assign(`${SIGNUP_URL}#email=${encodeURIComponent(email.trim())}`);
      setState("idle");
    } catch {
      setState("error");
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        className="minimal-button web-signup-toggle"
        onClick={() => {
          setOpen(true);
          ph?.capture(EVENTS.CTA_CLICKED, { source, cta_text: "Sign up on the web" });
        }}
      >
        Sign up on the web
      </button>
    );
  }

  return (
    <form className="web-signup" onSubmit={submit}>
      <label htmlFor={inputId}>Enter your email to sign up on the web</label>
      <div className="web-signup-row">
        <input
          id={inputId}
          type="email"
          required
          autoFocus
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={state === "submitting"}
        />
        <button type="submit" className="minimal-button" disabled={state === "submitting"}>
          {state === "submitting" ? "Saving…" : "Continue"}
        </button>
      </div>
      <p className="web-signup-note">We&apos;ll also email you Draft updates.</p>
      {state === "error" && (
        <p className="web-signup-note" role="alert">
          We couldn&apos;t save your email. Try again, or <a href={SIGNUP_URL}>continue without it</a>.
        </p>
      )}
    </form>
  );
}
