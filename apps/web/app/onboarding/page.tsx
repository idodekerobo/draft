import { cookies } from "next/headers";
import type { OnboardingView } from "draft-core/onboarding";
import { OnboardingContinuation } from "@/components/OnboardingContinuation";
import { API_URL } from "@/lib/config";
import { getServerAccessToken } from "@/lib/server-identity";

export default async function OnboardingPage() {
  const token = (await cookies()).get("draft_onboarding")?.value;
  const access = await getServerAccessToken();
  const headers: Record<string, string> = {};
  if (access) headers.authorization = `Bearer ${access}`;
  if (token) headers["x-draft-onboarding-capability"] = token;

  let view: OnboardingView | null = null;
  if (access || token) {
    try {
      const response = await fetch(`${API_URL}/onboarding/session`, { headers, cache: "no-store" });
      if (response.ok) view = (await response.json()) as OnboardingView;
    } catch {
      view = null;
    }
  }

  return <OnboardingContinuation initial={view} signedIn={Boolean(access)} />;
}
