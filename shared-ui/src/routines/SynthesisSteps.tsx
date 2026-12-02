"use client";

import { getHarness, type HarnessId } from "draft-core/harnesses";
import { SYNTHESIS_STEP_KEYS, SYNTHESIS_STEP_MODELS } from "draft-core/synthesis-steps";

const PURPOSE = {
  gather: "Reads the new sources and activity, and lists what changed. Writes nothing.",
  reconcile: "Checks each document against the sources and the code, and fixes or removes what is out of date.",
  organize: "Makes the documents agree, removes repeats, and keeps the people list right.",
  memory: "Adds what mattered to the day, week and month log.",
} as const;

const LABEL = { gather: "Gather", reconcile: "Reconcile", organize: "Organize", memory: "Memory" } as const;

/** The steps of a context update, and the model each uses on the chosen agent. Each step has its own model. Read only: Draft owns their instructions. */
export function SynthesisSteps({ harness }: { harness: HarnessId }) {
  const models = getHarness(harness)?.models ?? [];
  const modelLabel = (alias: string) => models.find((entry) => entry.alias === alias)?.label ?? alias;
  return (
    <section className="ui-routines__agent" aria-label="Steps of a context update">
      <h3 className="ui-routines__subheading">Steps</h3>
      <ol className="ui-synthesis-steps">
        {SYNTHESIS_STEP_KEYS.map((key) => (
          <li key={key} className="ui-synthesis-steps__item">
            <p className="ui-synthesis-steps__name">{LABEL[key]} <span className="ui-routines__secondary">uses {modelLabel(SYNTHESIS_STEP_MODELS[key][harness])}</span></p>
            <p className="ui-routines__secondary">{PURPOSE[key]}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}
