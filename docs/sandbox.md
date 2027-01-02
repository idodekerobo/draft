# Sandboxes

Draft runs your agents on small Linux machines in the cloud. This page says what is on them, what they can reach, and how
to add what your team needs.

## Where agents run

| | Starts | What is kept | Network |
| --- | --- | --- | --- |
| Cloud session | When you start or wake it | Its home folder and workspace, across sleeps | Restricted by default; you can choose open |
| Home's computer | When Home first needs it | Its home folder and workspace | Open |
| Routine run | Each time the routine runs | Nothing on the machine | Open |

Agents run as a normal user, never as root. Anything installed outside the home folder is gone when a machine restarts.
Context updates and summaries also run in sandboxes, but they do not use your cloud environment.

## What every sandbox has

- Debian bookworm.
- `git` and `gh`, signed in for the repositories your workspace connected. A routine needs GitHub access turned on.
- Node 22 with `npm`, Bun, `python3`, `psql`, `ripgrep`, `curl`, `unzip` and `tmux`.
- `claude` and `codex`.
- `render-short`, which makes short videos.

## Add your own tools

Each workspace has one **cloud environment**. Change it in Settings → Cloud environment, with
[`draft cloud`](./cli.md#cloud-environment-draft-cloud), or with the [`cloud.*` MCP tools](./mcp.md#cloud-environment).

- **Secrets:** env vars such as API keys.
- **System packages:** `apt` package names that Draft installs as root when a machine starts.
- **Setup script:** bash that runs as the agent's user before the agent starts.
- **Allowed hosts:** extra `host:port` pairs for a cloud session on the restricted network.

Packages are installed first, then the script runs. A failure in either does not stop the sandbox: the agent is told.
A change reaches a sandbox the next time it starts. You cannot replace the Dockerfile.

## Network

On the restricted network a cloud session reaches only GitHub (including release downloads), npm, PyPI, Anthropic,
OpenAI, Draft's API, the host the session's code came from and your allowed hosts. The open network reaches the
internet. Private network and cloud metadata addresses are blocked on both.

## Safety

**Code in a sandbox can read your secrets.** That includes anything an agent downloads and runs. Use keys with the least
access that does the job, and see [Secrets and safety](./cli.md#secrets-and-safety).

For how the image is built, see [the image README](../backend/src/sandbox/image/README.md).
