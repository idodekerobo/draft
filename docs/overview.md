# What is Draft?

Draft is the company brain for teams building with AI.

It turns decisions, product context, priorities, and activity from the tools your team already uses into a shared workspace. Connected agents can use that workspace so sessions start with the same understanding of the company instead of a private, stale copy of context. Your context is never locked in: you can export all of it at any time as a zip or folder of markdown files, from the web app, the desktop app, the CLI (`draft context export`), or through an agent on MCP (`context.export`). See [the CLI](./cli.md#export-your-context) and [MCP](./mcp.md).

You can use the hosted service at [draftai.us](https://draftai.us), or run the open-source stack in infrastructure you control.

## The product model

Draft has a server, a workspace on that server, and clients that talk to it.

**The server** is the Draft backend. It authenticates access, enforces organization, team, and workspace boundaries, ingests data from connected sources, and runs synthesis and routines. You can use the hosted service or self-host the backend yourself.

**The workspace** lives on the server and is the canonical company brain. It contains versioned context, source items, synthesis runs, connected-source state, and coding-agent session data.

**The clients** are three apps that read and manage the workspace through the server's API. None of them keeps its own copy of the company brain.

- **CLI** (`apps/cli`): the easiest way to set up hosted Draft from a computer. `draft onboarding` keeps the same progress as the web app. It is also scriptable access for reading context and skills, managing routines and viewing runs, connecting sources (`draft connections connect --provider <provider>`), reading and posting in connected Slack channels, exporting context, and setting up agent connections, including session capture that uploads local coding-agent sessions when enabled.
- **Web app** (`apps/web`): the same onboarding, plus sign-up, invites, and device pairing, and browsing context, activity, connections, and routines in the browser. A person or a computer-use agent can continue a CLI setup here.
- **Desktop app** (`apps/desktop`): optional. The same workspace views in a native app. It also connects the workspace's data sources (Slack, GitHub, Linear, Fireflies, Granola, Claude Code) and can read a local folder to seed a workspace.

Agents can attach through two supported paths: the remote MCP server for in-session context reads and managing routines, or the CLI for setup, scripts, context/skill reads, and routine management. Project-local hooks remain available for coding-session capture. These connection surfaces are intentionally evolving, but the authenticated workspace and API are the stable source of truth.

## Rooms

Rooms are where a team talks with each other and with its agents: channels for the whole workspace, group chats and direct messages. People and agents can share files there, and agents can post shorts, which are brief vertical video updates that name their sources. Your own server can post into a channel through a [room webhook](./webhooks.md). See [MCP: Rooms](./mcp.md#rooms).

## Work that runs later

Routines let an agent do work once at a chosen time, on a repeating schedule, or when something happens in a connected tool. You can create them through the CLI or MCP, and routine runs can schedule follow-ups on your behalf within limits on frequency, nesting and access.

The Routines tab manages repeating and event routines. Activity shows pending one-time routines under Upcoming, where you can cancel them, and past runs, where you can inspect results or run a one-time routine again. See [Routines](./routines.md) for examples and limits, or the [CLI](./cli.md#routines) and [MCP](./mcp.md#routines) references for commands and inputs.

## Delegating work

Home and Draft's cloud sessions can start Claude cloud sessions for you with `sessions.start`, be told when each one's reply is done, and carry on from the result without being asked. The sessions they start are ordinary sessions: they run in Draft Cloud with your Claude login, and they are visible to your team. A session can start others two levels deep, and you can have five started sessions running at once. Stopping the parent's work with `sessions.interrupt` also stops waiting for the child. Started sessions have names. Each started session works alone and reports back, unless its starter puts several in the same named team: then each is told who its teammates are and what they are doing, and they can message each other. Messages from a lead or a teammate show in the transcript as the agent's, marked Agent, not as yours. If a started session stops for a person's approval or answer, the session that started it is told, so it can ask you instead of waiting forever.

## How information flows

~~~text
Slack · GitHub · Fireflies · Granola · Linear · coding-agent sessions
                         |
                         v
         Draft API and ingestion workers
                         |
                         v
        Source items and workspace context
                         |
                         v
       Scheduled synthesis in Fly Machines
                         |
                         v
          New context version in the workspace
                         |
                         v
          Web app · desktop · CLI · MCP · connected agents
~~~

Connected sources can arrive through provider webhooks, provider APIs, or a local upload. The backend normalizes the input, schedules synthesis, runs bounded model work in a disposable sandbox, validates the result, and stores a new context version. Humans and clients can then inspect the current workspace.

## Hosted Draft

Hosted Draft provides the web app, API, Supabase project, and Fly sandbox infrastructure for you. The usual start on a computer is the CLI: install it, run `draft onboarding start --help`, and continue in the browser when the command prints a link. If the account is already signed in and already in a team, `draft onboarding status --json` returns `already_onboarded` and does not start another setup. You can also sign up at [draftai.us](https://draftai.us) and create or join a team in the web app. The desktop app is optional. See [the CLI](./cli.md#onboarding).

## Self-hosting

The open-source stack is self-hostable with:

- Supabase for auth, Postgres, storage, and row-level access control.
- A Bun backend for the API, ingestion, scheduling, and webhooks.
- Fly Machines for isolated synthesis runs.
- The Next.js web app for browser signup, invites, and pairing.
- The Electrobun desktop app configured for your URLs.
- The Bun CLI configured for your API and Supabase project.

Self-hosting currently requires deploying and configuring these services separately. See the root README and the individual app READMEs for the current environment variables and local launcher.

The Makefile does provide one-command local workflows: `make run-local` starts the local app stack, while `make dev-refresh` rebuilds and installs the local CLI binary. Those commands are development/runtime refresh commands, not a complete production deployment.

## What is local?

The local machine holds authentication state, project configuration, hook files, temporary capture data, desktop/CLI runtime files. When coding-session capture is enabled, a project hook reads the completed local transcript and sends it to the configured Draft API.

The local machine is not the authoritative home of the shared company brain. In hosted mode, the canonical workspace is stored by Draft's deployment. In self-hosted mode, it is stored by the operator's deployment.

## What is server-side?

The deployment stores and serves authenticated workspace context, source items, synthesis runs, coding-agent session records, and the credentials required to connect configured providers. Synthesis executes in sandboxed Fly Machines rather than inside the long-running API process.

## See also

- [Architecture](./architecture.md)
- [Privacy](./privacy.md)
- [Hosted team collaboration](./setting-up-collaboration.md)
- [Connect Draft to your agent](./connect-draft-to-your-agent.md)
- [Agent connections](./agent-plugins.md)
- [MCP and agent connections](./mcp.md)
- [CLI reference](./cli.md)
- [Routines](./routines.md)
