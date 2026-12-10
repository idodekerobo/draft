"use client";

import { X } from "lucide-react";
import type { NeedsYou } from "./types";

type Facts = NonNullable<NeedsYou["getStarted"]>;

interface Props {
  facts: Facts;
  onOpenConnections: () => void;
  onOpenRoutines: () => void;
  onDismiss: () => void;
  dismissing?: boolean;
}

/** Shown on Home until the person dismisses it, or a day after they finish all three steps. */
export function GetStartedChecklist({ facts, onOpenConnections, onOpenRoutines, onDismiss, dismissing }: Props) {
  const steps = [
    { id: "routine", label: "Make a routine", done: facts.routine, action: { label: "Open routines", run: onOpenRoutines } },
    { id: "source", label: "Connect a meeting source", done: facts.meetingSource, action: { label: "Connect", run: onOpenConnections } },
    { id: "knowledge", label: "Connect your email or Drive", done: facts.knowledge, action: { label: "Connect", run: onOpenConnections } },
  ];
  const doneCount = steps.filter((step) => step.done).length;
  return (
    <section className="ui-home-checklist" aria-labelledby="get-started-title">
      <div className="ui-home-checklist__header">
        <h3 id="get-started-title" className="ui-home-checklist__title">
          {facts.complete ? "You're set up" : "Get started"} {!facts.complete && <span className="ui-muted">{doneCount} of {steps.length}</span>}
        </h3>
        <button type="button" className="ui-home-panel__toggle" aria-label="Dismiss Get started" title="Dismiss" disabled={dismissing} onClick={onDismiss}><X size={16} aria-hidden="true" /></button>
      </div>
      <div className="ui-home-checklist__bar" role="progressbar" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={doneCount} aria-label="Get started progress"><span style={{ width: `${(doneCount / steps.length) * 100}%` }} /></div>
      <ul className="ui-rows">
        {steps.map((step) => (
          <li key={step.id} className="ui-activity-row ui-home-row">
            <div className="ui-activity-row__text ui-home-checklist__text">
              <span className="ui-home-checklist__label"><span className={`ui-home-checklist__circle${step.done ? " ui-home-checklist__circle--done" : ""}`} aria-hidden="true">{step.done ? "✓" : ""}</span><span>{step.label}<span className="ui-visually-hidden">{step.done ? " (done)" : " (not done)"}</span></span></span>
            </div>
            <div className="ui-home-row__actions">
              {!step.done && <button type="button" className="ui-btn" aria-label={step.label} onClick={step.action.run}>{step.action.label}</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
