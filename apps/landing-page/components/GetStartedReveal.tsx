"use client";

import { useState } from "react";
import { usePostHog } from "posthog-js/react";
import { EVENTS } from "@/lib/analytics";
import StartOptions from "@/components/StartOptions";

export default function GetStartedReveal({ source }: { source: string }) {
  const ph = usePostHog();
  const [stage, setStage] = useState<"button" | "leaving" | "options">("button");

  if (stage === "options") {
    return (
      <div className="start-reveal">
        <StartOptions source={source} />
      </div>
    );
  }

  return (
    <button
      type="button"
      className={`minimal-button${stage === "leaving" ? " start-leaving" : ""}`}
      disabled={stage === "leaving"}
      onAnimationEnd={() => setStage("options")}
      onClick={() => {
        setStage("leaving");
        ph?.capture(EVENTS.CTA_CLICKED, { source, cta_text: "Get Started" });
      }}
    >
      Get Started
    </button>
  );
}
