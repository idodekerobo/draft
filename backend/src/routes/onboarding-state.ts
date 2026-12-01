import { isOnboardingOutcome, type OnboardingOutcome } from "draft-core/onboarding";
import { withCors } from "../auth/with-cors";
import { verifyRequest } from "../auth/verify";
import { productionOnboarding } from "../onboarding/production";
import type { OnboardingResult } from "../onboarding/service";

function capabilityOf(req: Request): string | null {
  const header = req.headers.get("x-draft-onboarding-capability");
  return header && header.length > 0 ? header : null;
}

async function callerOf(req: Request) {
  const verified = await verifyRequest(req);
  return { userId: verified?.userId ?? null, capability: capabilityOf(req) };
}

function jsonResult(result: OnboardingResult): Response {
  if (!result.ok) return Response.json({ error: result.code, message: result.message }, { status: result.status });
  return Response.json(result.continuationUrl ? { ...result.view, continuationUrl: result.continuationUrl } : result.view);
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    return body && typeof body === "object" ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function outcomesOf(body: Record<string, unknown>): OnboardingOutcome[] | null {
  if (!Array.isArray(body.outcomes)) return null;
  const outcomes = body.outcomes.filter((item): item is OnboardingOutcome => typeof item === "string" && isOnboardingOutcome(item));
  return outcomes;
}

export const startPOST = withCors(async (req: Request) => {
  const body = await readJson(req);
  const caller = await callerOf(req);
  const invite = typeof body.invite === "string" ? body.invite.split("/").filter(Boolean).pop() ?? null : null;
  const result = await productionOnboarding().start({
    ...caller,
    setupId: typeof body.setupId === "string" ? body.setupId : null,
    outcomes: outcomesOf(body),
    noOutcome: body.noOutcome === true,
    teamName: typeof body.teamName === "string" ? body.teamName : null,
    inviteToken: invite,
  });
  return jsonResult(result);
});

export const sessionGET = withCors(async (req: Request) => {
  return jsonResult(await productionOnboarding().session(await callerOf(req)));
});

export const currentGET = withCors(async (req: Request) => {
  const caller = await callerOf(req);
  if (!caller.userId) return Response.json({ error: "unauthorized" }, { status: 401 });
  return jsonResult(await productionOnboarding().current(caller.userId));
});

export const statusGET = withCors(async (req: Bun.BunRequest<"/onboarding/:id">) => {
  return jsonResult(await productionOnboarding().status(req.params.id, await callerOf(req)));
});

export const resumePOST = withCors(async (req: Bun.BunRequest<"/onboarding/:id/resume">) => {
  const body = await readJson(req);
  return jsonResult(await productionOnboarding().resume({ ...(await callerOf(req)), setupId: req.params.id, reissue: body.reissue === true }));
});

export const cancelPOST = withCors(async (req: Bun.BunRequest<"/onboarding/:id/cancel">) => {
  return jsonResult(await productionOnboarding().cancel(req.params.id, await callerOf(req)));
});
