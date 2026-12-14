import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const SOURCES = ["shared-ui/src", "apps/web/app", "apps/web/components", "apps/desktop/src/app"];
// A wait written as text in place of content. Button labels ("Loading…" while saving) do not match.
const TEXT_LOADER = /(>\s*|title=")(Loading|Checking)\b[^<>"{}]*(…|&apos;)/;

/** Screens not moved yet. Take a file off this list when it gets its skeleton; do not add to it. */
const NOT_YET: string[] = [
  "apps/desktop/src/app/components/views/ConnectionsView.tsx",
  "apps/desktop/src/app/components/views/ContextViewer.tsx",
  "apps/desktop/src/app/components/views/SettingsView.tsx",
  "apps/desktop/src/app/components/views/onboarding/DesktopOnboarding.tsx",
  "apps/web/app/(workspace)/(shell)/context/page.tsx",
  "apps/web/app/(workspace)/(shell)/loading.tsx",
  "apps/web/app/(workspace)/welcome/page.tsx",
  "apps/web/components/ApprovePairing.tsx",
  "apps/web/components/ConnectRequest.tsx",
  "apps/web/components/WebToolList.tsx",
  "shared-ui/src/activity/ActivityPanel.tsx",
  "shared-ui/src/activity/RunDetailView.tsx",
  "shared-ui/src/integrations/DriveFoldersPanel.tsx",
  "shared-ui/src/integrations/SlackChannelPicker.tsx",
  "shared-ui/src/integrations/TeamSessionRepos.tsx",
  "shared-ui/src/live-sessions/agent-transcript.tsx",
  "shared-ui/src/routines/CapabilityFields.tsx",
];

test("waits for data show a skeleton, not a line of text", async () => {
  const found = new Set<string>();
  for (const source of SOURCES) {
    for await (const file of new Glob("**/*.tsx").scan(join(ROOT, source))) {
      if (file.includes(".test.")) continue;
      if (TEXT_LOADER.test(await Bun.file(join(ROOT, source, file)).text())) found.add(`${source}/${file}`);
    }
  }
  expect([...found].sort()).toEqual([...NOT_YET].sort());
});
