# Draft

Draft is the company brain for teams building with AI.

It turns the decisions, context, and activity scattered across your team's tools into a shared workspace that every connected agent can use. Agents attach to Draft through MCP or the local CLI, so each session can use the same current understanding of the company, product, priorities, and decisions.

Draft is available as a hosted service at [draftai.us](https://draftai.us), and the open-source stack can also be self-hosted.

![Draft Screenshot](assets/onboarding-screenshot.png)

## How Draft works

~~~text
Your tools and agent sessions
  Slack · GitHub · Fireflies · Linear · Granola · Google Drive · Gmail · Claude Code
             |
             v
Local capture + agent connection
  Desktop · CLI · MCP · project hooks
             |
             v
Draft API and workspace
  Auth · connections · context versions · session history
             |
             v
Server-side synthesis
  Scheduled ingestion and sandboxed Fly Machine runs
             |
             v
Company brain
  Shared context available to the web app, desktop, CLI, and agents
~~~

### What happens on the server

The Draft backend is the control plane for a team workspace. It handles authentication, organizations, invitations, connections, webhooks, source data, coding-agent sessions, context versions, and synthesis runs.

Synthesis runs execute in disposable [Fly Machines](https://fly.io/docs/machines/) so model-backed processing is isolated from the long-running API. The backend schedules the work, prepares a bounded input bundle, starts the sandbox, validates the result, and commits the resulting context version to the workspace.

The hosted service runs this stack for you. In a self-hosted deployment, these services run in infrastructure you control.

### What happens locally

The local components connect your agents and computer to the Draft workspace:

- The Electrobun desktop app signs in, displays the shared workspace, manages connections, and shows synthesis activity.
- The CLI authenticates against the configured Draft API, can read workspace context and coding-agent session data, and can connect/disconnect the workspace's hosted connections (GitHub, Slack, Linear, Fireflies, Granola, Google Drive, Gmail, Claude Code) directly — see `draft connections` in the [CLI reference](./docs/cli.md).
- The remote MCP server lets supported agents work with the authenticated workspace directly during a session. Agents can read and edit context, read and manage shared skills, and use connections, sessions, activity, routines, rooms, and room webhooks. The full tool list is in the [MCP guide](./docs/mcp.md).
- The CLI is the scriptable connection path: it can read context and skills, configure project instruction files, install session capture, and manage hosted connections. Use MCP for direct in-session access and the CLI for setup, scripts, and explicit reads.
- The CLI can install a Claude Code project hook that reads a completed transcript from the project machine and sends it to the configured Draft API. The local machine keeps authentication state, project configuration, and temporary capture/runtime files.

The canonical company brain is the workspace in the Draft deployment, not a Git repository on the user's machine. Local files are connection state, caches, runtime state, or source material waiting to be uploaded.

## Use hosted Draft

1. Sign up at [draftai.us](https://draftai.us).
2. Download the Draft desktop app for macOS Apple Silicon.
3. Sign in and create or join a team workspace.
4. Connect the providers your team uses.
5. Connect your coding agents through MCP, or use the CLI/plugin setup for project-local instructions and session capture.

The hosted web app handles account creation, sign-in, desktop pairing, and team invitations. The desktop app is the primary workspace surface today; the CLI is useful for agents, scripts, and session access.

## Run from source

This runs the full local stack from a clone of this repository. You need [Bun](https://bun.sh) and `lsof`.

### 1. Install dependencies

~~~bash
git clone https://github.com/idodekerobo/draft.git
cd draft
bun install
~~~

### 2. Create the staging env file

Copy `.env.example` to `.env.staging` in the repo root, then fill in the private values. Git ignores `.env.staging`, so the file stays on your machine. `make run-local` loads `.env.staging` by default.

~~~bash
cp .env.example .env.staging
~~~

### 3. Link the development env file

Bun loads `.env.development` when `NODE_ENV` is unset. Link it to the staging file, so bare `bun run` and `bun -e` commands use the staging values:

~~~bash
ln -s .env.staging .env.development
~~~

Bun reads env files from the current directory. Run bare commands from the repo root. From a subdirectory, they load no Draft config.

### 4. Start the stack

~~~bash
make run-local
~~~

The local launcher starts:

| Service | Default address | Role |
|---|---|---|
| Web app | http://localhost:3000 | Auth, invites, pairing |
| Landing page | http://localhost:3001 | Marketing site |
| Backend | http://localhost:8787 locally | API, ingestion, scheduling |
| Desktop | Electrobun dev window | Workspace client |

The full local stack needs a publicly reachable HTTPS value for DRAFT_API_BASE_URL because the backend schedules callbacks and receives external webhooks. A tunnel such as ngrok is currently required for local development of those flows. `make run-local` validates the required URLs, ports, Supabase values, GitHub App values, and Fly sandbox values before starting.

### 5. Rebuild the CLI after changes

After you change `apps/cli/`, rebuild and install the local CLI binary:

~~~bash
make dev-refresh
~~~

## Self-host Draft

Self-hosting runs the same product architecture under your control:

- **Supabase** for authentication, Postgres data, storage, and row-level access control.
- **Bun backend** for the Draft API, ingestion, scheduling, webhooks, and workspace access.
- **Fly Machines** for disposable sandboxed synthesis runs.
- **Next.js web app** for authentication, invitations, and browser access.
- **Electrobun desktop app** configured to point at your API and web app.
- **Bun CLI** configured to point at your API and Supabase project.

The repository has no single-command production deployment. To run the stack locally, see [Run from source](#run-from-source). A self-hosted production deployment still requires configuring and deploying each service, applying the Supabase migrations, creating the required GitHub App credentials, and providing the backend's Fly Machines configuration.

See the app READMEs for standalone development and deployment configuration:

- [Backend](./backend/README.md)
- [Desktop](./apps/desktop/README.md)
- [Web app](./apps/web/README.md)
- [Landing page](./apps/landing-page/README.md)
- [CLI and agent integration](./cli-agent-plugin/README.md)

## Repository structure

~~~text
draft/
├── backend/              # Bun API, ingestion, scheduler, and synthesis orchestration
├── apps/
│   ├── web/              # Next.js auth, invite, and browser application
│   ├── desktop/          # Electrobun desktop workspace client
│   ├── landing-page/     # Next.js marketing site
│   └── cli/              # Bun CLI for hosted or self-hosted API access
├── shared-ui/            # Shared React UI for home, sessions, routines, integrations, and onboarding
├── core/                 # Shared domain logic for auth, routines, sessions, sources, and synthesis
├── cli-agent-plugin/     # Current, evolving agent connection integrations
├── supabase/             # Database migrations and local Supabase configuration
├── db/                   # Hand-maintained snapshots of the current schema, functions, and storage
├── docs/                 # Product and technical documentation
├── scripts/              # Local stack, CLI install, and maintenance scripts
└── Makefile              # Local stack and release automation
~~~

## Current connections

The backend currently supports connections for GitHub, Slack, Linear, Fireflies, Granola, Google (Drive and Gmail), and Claude Code session capture. GitHub is a connection and source of activity, and can also be used for source import. It is no longer the primary team-context synchronization layer.

Connect or manage any of these from the desktop app, or from the CLI: `draft connections list` reports each provider's status, `draft connections connect --provider <provider>` walks through that provider's setup (a browser sign-in for GitHub, Slack, and Google; a hidden credential prompt for Linear, Claude Code, Fireflies, and Granola; Slack can use either), and `draft connections disconnect --provider <provider> --yes` revokes it. Slack additionally supports `draft connections list --provider slack --available` to see every public channel, `join` and `leave` to choose the bot's channels, and `read` and `post` to use them. Google Drive files in synced folders can also be created, edited and commented on with `draft connections create`, `edit` and `post`, using the asker's own Google login. See [docs/cli.md](./docs/cli.md#hosted-connections) for the full command reference, including automation flags (`--credential-stdin`/`--credential-fd`) and the JSON Lines event contract.

## Connect agents with MCP or CLI

Draft gives agents two ways to reach the same hosted company brain:

- **MCP** — register `https://api.draftai.us/mcp` in Claude Code, Codex, or another MCP-compatible agent. The first connection opens Draft's OAuth sign-in and consent flow. Agents can then read and change workspace context, use shared skills, and work with connections, sessions, and routines. Your own server can post into a Draft channel through a [room webhook](./docs/webhooks.md).
- **CLI** — install `draft`, run `draft auth login`, and use `draft context read --all` or `draft skills read <name>`. Run `draft add <tool> --dir <path>` when an agent should discover Draft through the project's agent instruction file.

MCP is workspace-scoped: it never accepts a workspace ID from the agent, and access is resolved from the authenticated user's team. For the exact MCP configuration, available tools, and self-hosted setup, see the [MCP and agent connections guide](./docs/mcp.md).

Use `draft workspace invite-link` to get a reusable invite link for a teammate the person has approved.

## Cloud environment

Each workspace has one cloud environment for the sandboxes its agents run on: cloud sessions, Home's computer and routine runs. It holds a setup script (bash that installs your CLIs and tools), `apt` packages, the extra hosts a restricted sandbox may reach, and secrets that become env vars. Change it in Settings, with `draft cloud`, or with the `cloud.*` MCP tools. Code in a sandbox can read the secrets, so use keys with the least access that does the job. See [docs/sandbox.md](./docs/sandbox.md).

## CLI

Install a released CLI binary without cloning the repository:

~~~bash
curl -fsSL https://raw.githubusercontent.com/idodekerobo/draft/main/scripts/install-cli.sh | bash
~~~

The installer supports macOS arm64/x64 and Linux x64. The CLI uses the hosted Draft API by default. For another deployment, set DRAFT_API_BASE_URL, DRAFT_APP_URL, DRAFT_SUPABASE_URL, and DRAFT_SUPABASE_PUBLISHABLE_KEY as appropriate for that deployment.

Common commands:

~~~bash
draft auth login
draft auth whoami
draft context list
draft context read --all
draft skills list
draft skills read <name>
draft sessions list
draft connections list
draft connections connect --provider github
draft --help
~~~

See [docs/cli.md](./docs/cli.md) for the current CLI surface.

## Documentation

- [What is Draft](./docs/overview.md)
- [Architecture](./docs/architecture.md)
- [Privacy](./docs/privacy.md)
- [Hosted team collaboration](./docs/setting-up-collaboration.md)
- [Agent connections](./docs/agent-plugins.md)
- [MCP and agent connections](./docs/mcp.md)
- [How context reaches agents](./docs/how-context-injection-works.md)
- [CLI reference](./docs/cli.md)
- [Sandboxes: what is on them and how to add tools](./docs/sandbox.md)
- [Room webhooks](./docs/webhooks.md)
- [Synthesis and proposals](./docs/proposals.md)

## Platform support

- Hosted web app: any supported modern browser.
- Desktop app: macOS on Apple Silicon today.
- CLI releases: macOS arm64/x64 and Linux x64.
- Agent integration: current hooks require a POSIX shell; the connection surface is evolving.
