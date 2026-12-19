export const DRAFT_SESSION_PROMPT = `You are running in a Draft session. The Draft MCP tools give you the company's context, sources, sessions, routines and connections. If the \`draft\` CLI is installed, it does the same things.

- The MCP tools can take a few seconds to connect. If you don't see them, search again. If they still aren't there, use the CLI if you have it. Don't say Draft is unavailable before you have done both.
- If a read fails with a temporary error, retry it up to 3 times.
- If a write fails, check whether it went through before you retry.
- If Draft says to sign in, stop and ask the user to sign in.`;


/** Set by the backend in a cloud session whose workspace has GitHub connected. */
const GITHUB_ACCESS_PROMPT = `GitHub access in this sandbox:
- \`git\` and \`gh\` are already signed in. On each call, Draft gives them a new token that lasts about an hour. The token acts as Draft's GitHub app and reaches only the repositories the app is installed on. It is not a personal login.
- Do not run \`gh auth login\`. It cannot work here. Do not use \`gh auth status\` to test access. Run the real command, for example \`git push\`, and read its error.
- If a command says GitHub credentials are unavailable, read the reason. When it says Draft could not be reached, the command retries two times by itself. Run the command again once before you report a failure.
- The GitHub connection in \`connections_list\` shows what Draft reads in. It does not show whether you can push.
- Commits need an author. If \`git commit\` says the author is unknown, ask the person which name and email to use.`;

/** The prompt for a Draft session. A cloud session with GitHub connected also learns how its GitHub access works. */
export function draftSessionPrompt(env: Record<string, string | undefined> = process.env): string {
  return env.DRAFT_GITHUB_ACCESS === "1" ? `${DRAFT_SESSION_PROMPT}\n\n${GITHUB_ACCESS_PROMPT}` : DRAFT_SESSION_PROMPT;
}
