// Entry of the computer server in a sandbox machine. Bundled by `bun run build:computer`.
import { setUploadSecrets } from "draft-core/host/secret-mask";
import { runSetupScript, withPackagesError } from "draft-core/host/setup-script";
import { makeUndumpable } from "draft-core/host/undumpable";
import { createComputerServer, type SetupState } from "./computer/server";
import { takeCloudEnvironment } from "./host/config";

const token = process.env.DRAFT_COMPUTER_TOKEN;
if (!token || token.length < 32) {
  console.error("[computer] fatal: DRAFT_COMPUTER_TOKEN must be at least 32 characters");
  process.exit(1);
}
const root = process.env.DRAFT_COMPUTER_ROOT ?? "/data/workspace";
// Commands run as this server's user, so they must not be able to read its token.
if (process.platform === "linux" && !makeUndumpable()) console.error("[computer] could not protect the process");
delete process.env.DRAFT_COMPUTER_TOKEN;
const secrets = takeCloudEnvironment(process.env);
setUploadSecrets(Object.values(secrets));
const script = process.env.DRAFT_SETUP_SCRIPT ?? "";
delete process.env.DRAFT_SETUP_SCRIPT;
// HOME is on the volume, so an unchanged script is not run again. Commands wait for it; health does not.
const setup = runSetupScript({ script, home: process.env.HOME ?? "/data", secrets, remember: true }).then((ran) => withPackagesError(ran, process.env)).then((result): SetupState =>
  result.status === "failed" ? { status: "failed", exitCode: result.exitCode, timedOut: result.timedOut, tail: result.tail } : { status: "ok" },
);
const server = createComputerServer({ token, root, stateDir: process.env.DRAFT_COMPUTER_STATE ?? "/data/.draft/computer", setup });
await server.recover();
Bun.serve({ port: Number(process.env.DRAFT_COMPUTER_PORT ?? 8080), hostname: "0.0.0.0", idleTimeout: 120, fetch: server.fetch });
console.log("[computer] listening");
