import { describe, expect, it } from "bun:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ANY_RUN, toolNeedsApproval } from "draft-core/tools";
import { createWebhookTools } from "../../../metaharness/tools/definitions/webhooks";

const tools = createWebhookTools({} as SupabaseClient);

describe("webhook tools", () => {
  it("are for a person only, never a routine or synthesis run", () => {
    for (const tool of tools) {
      expect(tool.allowedOrigins).toEqual(["person"]);
      for (const kind of ANY_RUN) expect(tool.allowedOrigins).not.toContain(kind);
    }
  });

  it("need a person's approval to open or close access", () => {
    expect(["webhooks.list", "webhooks.create", "webhooks.revoke"].map(toolNeedsApproval)).toEqual([false, true, true]);
  });
});
