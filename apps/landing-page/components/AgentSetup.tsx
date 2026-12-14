"use client";

import { useState } from "react";
import { usePostHog } from "posthog-js/react";
import { EVENTS } from "@/lib/analytics";

const SKILLS_REPO = "https://github.com/idodekerobo/draft-company-harness-skills";
const SETUP_PROMPT =
  "Read https://raw.githubusercontent.com/idodekerobo/draft-company-harness-skills/main/skills/setup-draft/SKILL.md and set up Draft for me.";

export default function AgentSetup({ source }: { source: string }) {
  const ph = usePostHog();
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(SETUP_PROMPT);
    } catch {
      return; // The prompt stays selectable on screen.
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    ph?.capture(EVENTS.AGENT_PROMPT_COPIED, { source });
  }

  return (
    <div className="agent-setup">
      <p className="agent-setup-label">Paste this into Claude Code, Codex or your agent</p>
      <div className="agent-setup-box">
        <code>{SETUP_PROMPT}</code>
        <button type="button" className="minimal-button" onClick={copy}>
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <a
        className="agent-setup-link"
        href={SKILLS_REPO}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => ph?.capture(EVENTS.GITHUB_CLICKED, { source, target: "skills" })}
      >
        View all skills on GitHub <span aria-hidden="true">↗</span>
      </a>
    </div>
  );
}
