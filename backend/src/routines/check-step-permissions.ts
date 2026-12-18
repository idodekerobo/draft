import { checkRoutineSteps } from "draft-core/routine-steps";
import type { AgentRoutineConfig } from "./config";
import { routinePermissions } from "./run-spec";

/**
 * True when every step of the routine asks for no more than the routine may use. The check allows what the owner's
 * Gmail connection could add, because that is only known at launch; a run keeps only what the routine really has.
 */
export function stepPermissionsFit(config: AgentRoutineConfig, options: { driveMayDefaultOn?: boolean } = {}): boolean {
  if (!config.steps) return true;
  // A new routine that leaves canEditDrive out may still get it on by default; the service checks again after.
  const effective = options.driveMayDefaultOn && config.canEditDrive === undefined ? { ...config, canEditDrive: true, ...(config.canUseCalendar === undefined ? { canUseCalendar: true } : {}) } : config;
  const result = checkRoutineSteps(config.steps, { harness: config.harness, routinePermissions: routinePermissions(effective, new Set(["gmail", "google_drive", "google_calendar"])), allowSourceBatches: false });
  return result.ok;
}
