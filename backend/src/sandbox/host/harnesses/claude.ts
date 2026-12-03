import { join } from "node:path";
import { hostLog } from "../log";
import { writeDraftMcpConfig } from "../mcp-config";
import type { HarnessHostHooks } from "./types";

/** Claude reads its login from the pane's environment and Draft's tool server from ~/.claude.json, written on every start. */
export const claudeHostHooks: HarnessHostHooks = {
  prepare({ config }) {
    if (!config.mcp) {
      hostLog("info", "mcp_not_configured");
      return { redactions: [] };
    }
    try {
      writeDraftMcpConfig(join(config.home, ".claude.json"), config.mcp.url);
    } catch (error) {
      throw new Error(`mcp_config_failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { redactions: [] };
  },
};
