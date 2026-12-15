"use client";

import { createContext, useContext, type ReactNode } from "react";
import type { TrackFn } from "../analytics/events";
import type { SynthesisRunsPage } from "../activity/ActivityList";
import type { RunDetail, StepRunTranscript } from "../activity/run-detail-types";
import type { ActResult, DecideResult, NeedsYou, NotificationAction } from "../home/types";
import type { CreateRoutineInput, Routine, RoutinePatch, RoutineRun, RoutineRunOutcome, RoutinesResponse } from "../routines/types";
import type { PersonalMemoryDocument } from "../context/PersonalMemory";

/** Reads both apps share. Web implements it with the HTTP API, desktop with RPC. */
export interface DraftApi {
  listPersonalMemory(): Promise<PersonalMemoryDocument[]>;
  readPersonalMemory(path: string): Promise<{ path: string; content: string }>;
  deletePersonalMemory(path: string): Promise<void>;
  /** The newest runs, a page at a time. `before` is a run's cursor (see runCursor); omit it for the first page, which also carries upcoming routines. */
  getRuns(before?: string, options?: { mine?: boolean }): Promise<SynthesisRunsPage>;
  /** What needs this person now: approvals, questions, their to-dos, broken connections, failed sends. */
  getNeedsYou(): Promise<NeedsYou>;
  /** Hides the Get started checklist for good, on every device. */
  dismissGetStarted(): Promise<void>;
  /** Marks one of the person's notifications done or not mine, or undoes that. A refusal comes back as `ok: false`. */
  actOnNotification(id: string, action: NotificationAction): Promise<ActResult>;
  /** Answers a question an agent asked the person. A refusal comes back as `ok: false`. */
  answerQuestion(id: string, text: string): Promise<ActResult>;
  /** Approves or rejects a person Draft found. Admins only; a refusal comes back as `ok: false`. */
  decidePerson(personId: string, decision: "approve" | "reject"): Promise<DecideResult>;
  getRoutines(): Promise<RoutinesResponse>;
  updateRoutine(id: string, patch: RoutinePatch): Promise<Routine>;
  createRoutine(input: CreateRoutineInput): Promise<Routine>;
  /** Hides an agent routine and stops its runs. Its past runs stay. */
  deleteRoutine(id: string): Promise<void>;
  /** One routine's runs, 50 at a time; `before` is the last shown run's cursor (see routineRunCursor). */
  getRoutineRuns(id: string, before?: string): Promise<RoutineRun[]>;
  runRoutine?(id: string): Promise<RoutineRunOutcome>;
  /** A run of a routine or of synthesis, with its steps. */
  getRunDetail?(runId: string): Promise<RunDetail>;
  /** A page of a step run's transcript. */
  getRunTranscript?(runId: string, cursor?: number): Promise<StepRunTranscript>;
  getRoutineSlackChannels?(): Promise<Array<{ id: string; name: string }>>;
  getRoutineGithubRepos?(): Promise<string[]>;
}

const DraftApiContext = createContext<DraftApi | null>(null);

const DraftTrackContext = createContext<TrackFn>(() => {});
export const useDraftTrack = () => useContext(DraftTrackContext);

export function DraftApiProvider({ api, children, track }: { api: DraftApi; children: ReactNode; track?: TrackFn }) {
  return <DraftTrackContext.Provider value={track ?? (() => {})}><DraftApiContext.Provider value={api}>{children}</DraftApiContext.Provider></DraftTrackContext.Provider>;
}

export function useDraftApi(): DraftApi {
  const api = useContext(DraftApiContext);
  if (!api) throw new Error("DraftApiProvider is required");
  return api;
}
