import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { DRAFT_ROOT } from "draft-core/config";

export interface LocalOnboarding {
  setupId: string;
  capability: string | null;
  pairingCode: string | null;
  pairingExpiresAt: string | null;
}

export function onboardingFilePath(root = DRAFT_ROOT): string {
  return join(root, "personal", "cli-onboarding.json");
}

export function readLocalOnboarding(root = DRAFT_ROOT): LocalOnboarding | null {
  try {
    const value = JSON.parse(readFileSync(onboardingFilePath(root), "utf8")) as Partial<LocalOnboarding>;
    if (typeof value.setupId !== "string") return null;
    return {
      setupId: value.setupId,
      capability: typeof value.capability === "string" ? value.capability : null,
      pairingCode: typeof value.pairingCode === "string" ? value.pairingCode : null,
      pairingExpiresAt: typeof value.pairingExpiresAt === "string" ? value.pairingExpiresAt : null,
    };
  } catch {
    return null;
  }
}

export function clearLocalOnboarding(root = DRAFT_ROOT): void {
  try { unlinkSync(onboardingFilePath(root)); } catch { /* already gone */ }
}

export function writeLocalOnboarding(state: LocalOnboarding, root = DRAFT_ROOT): void {
  const path = onboardingFilePath(root);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* the write mode already restricts it */ }
}
