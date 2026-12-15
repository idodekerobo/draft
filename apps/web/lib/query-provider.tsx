"use client";

import {
  DraftQueryProvider,
  slackChannelsFromConnections,
  toRoutineError,
  type ConnectionsListAnswer,
  type DraftApi,
  type NeedsYou,
  type Routine,
  type RoutineRun,
  type RoutineRunOutcome,
  type RoutinesResponse,
  type SynthesisRunsPage,
  type RunDetail,
  type StepRunTranscript,
} from "draft-shared-ui";
import type { ReactNode } from "react";
import { useAnalytics } from "./analytics/AnalyticsProvider";
import { apiFetch, ApiError } from "@/lib/api";
import { callTool } from "@/lib/tools";

export function WebQueryProvider({ workspaceId, children }: { workspaceId: string; children: ReactNode }) {
  const { track } = useAnalytics();
  const api: DraftApi = {
    listPersonalMemory: async () => (await callTool<{ documents: import("draft-shared-ui").PersonalMemoryDocument[] }>(apiFetch, workspaceId, "context.list", { scope: "personal" })).documents,
    readPersonalMemory: async (path) => {
      const result = await callTool<{ documents: Array<{ path: string; content: string }> }>(apiFetch, workspaceId, "context.read", { scope: "personal", paths: [path] });
      if (!result.documents[0]) throw new Error("Document not found");
      return result.documents[0];
    },
    deletePersonalMemory: async (path) => { await callTool(apiFetch, workspaceId, "context.write", { scope: "personal", summary: "Deleted from the app", changes: [{ path, delete: true }] }); },
    getRuns: (before, options) => {
      const query = [before ? `before=${encodeURIComponent(before)}` : "", options?.mine ? "mine=1" : ""].filter(Boolean).join("&");
      return apiFetch<SynthesisRunsPage>(`/workspaces/${workspaceId}/synthesis-runs${query ? `?${query}` : ""}`);
    },
    getNeedsYou: async () => (await apiFetch<{ output: NeedsYou }>(`/workspaces/${workspaceId}/tools/home.needs_you`, { method: "POST", body: "{}" })).output,
    dismissGetStarted: async () => { await apiFetch(`/workspaces/${workspaceId}/tools/home.dismiss_get_started`, { method: "POST", body: "{}" }); },
    actOnNotification: async (id, action) => {
      try {
        const answer = await apiFetch<{ output: { state: "open" | "done" | "not_mine" | "retracted"; changed: boolean } }>(`/workspaces/${workspaceId}/tools/notifications.${action}`, { method: "POST", body: JSON.stringify({ notificationId: id }) });
        return { ok: true, state: answer.output.state, changed: answer.output.changed };
      } catch (error) {
        if (error instanceof ApiError && typeof error.detail?.message === "string") return { ok: false, code: typeof error.detail.code === "string" ? error.detail.code : error.code, message: error.detail.message };
        throw error;
      }
    },
    answerQuestion: async (id, text) => {
      try {
        const answer = await apiFetch<{ output: { state: "open" | "done" | "not_mine" | "retracted"; changed: boolean } }>(`/workspaces/${workspaceId}/tools/notifications.answer`, { method: "POST", body: JSON.stringify({ notificationId: id, text }) });
        return { ok: true, state: answer.output.state, changed: answer.output.changed };
      } catch (error) {
        if (error instanceof ApiError && typeof error.detail?.message === "string") return { ok: false, code: typeof error.detail.code === "string" ? error.detail.code : error.code, message: error.detail.message };
        throw error;
      }
    },
    decidePerson: async (personId, decision) => {
      try {
        await apiFetch(`/workspaces/${workspaceId}/tools/people.${decision}`, { method: "POST", body: JSON.stringify({ personId }) });
        return { ok: true };
      } catch (error) {
        if (error instanceof ApiError && typeof error.detail?.message === "string") return { ok: false, code: typeof error.detail.code === "string" ? error.detail.code : error.code, message: error.detail.message };
        throw error;
      }
    },
    getRoutines: () => apiFetch<RoutinesResponse>(`/workspaces/${workspaceId}/schedules`),
    updateRoutine: async (id, patch) => {
      try {
        return await apiFetch<Routine>(`/workspaces/${workspaceId}/schedules/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      } catch (error) {
        if (error instanceof ApiError) throw toRoutineError(error.code, error.field);
        throw error;
      }
    },
    createRoutine: async (input) => {
      try {
        return await apiFetch<Routine>(`/workspaces/${workspaceId}/schedules`, { method: "POST", body: JSON.stringify(input) });
      } catch (error) {
        if (error instanceof ApiError) throw toRoutineError(error.code, error.field);
        throw error;
      }
    },
    deleteRoutine: async (id) => {
      try {
        await apiFetch<null>(`/workspaces/${workspaceId}/schedules/${id}`, { method: "DELETE" });
      } catch (error) {
        if (error instanceof ApiError) throw new Error(typeof error.detail?.message === "string" ? error.detail.message : toRoutineError(error.code, error.field).message);
        throw error;
      }
    },
    runRoutine: async (id) => {
      try {
        return (await apiFetch<{ outcome: RoutineRunOutcome }>(`/workspaces/${workspaceId}/schedules/${id}/run`, { method: "POST" })).outcome;
      } catch (error) {
        if (error instanceof ApiError) throw new Error(typeof error.detail?.message === "string" ? error.detail.message : toRoutineError(error.code, error.field).message);
        throw error;
      }
    },
    getRoutineSlackChannels: async () => {
      return slackChannelsFromConnections(await apiFetch<ConnectionsListAnswer>(`/workspaces/${workspaceId}/tools/connections.list`, { method: "POST", body: JSON.stringify({ provider: "slack" }) }));
    },
    getRoutineGithubRepos: async () => (await apiFetch<{ repos: string[] }>(`/workspaces/${workspaceId}/routine-repositories`)).repos,
    getRunDetail: (runId) => apiFetch<RunDetail>(`/workspaces/${workspaceId}/runs/${runId}`),
    getRunTranscript: (runId, cursor) => apiFetch<StepRunTranscript>(`/workspaces/${workspaceId}/runs/${runId}/transcript${cursor === undefined ? "" : `?cursor=${cursor}`}`),
    getRoutineRuns: async (id, before) => (await apiFetch<{ runs: RoutineRun[] }>(`/workspaces/${workspaceId}/schedules/${id}/runs${before ? `?before=${encodeURIComponent(before)}` : ""}`)).runs,
  };
  return <DraftQueryProvider api={api} track={track}>{children}</DraftQueryProvider>;
}
