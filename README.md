<h1 align="center">
  <img src="web/public/icon.svg" alt="" width="56" valign="middle" />&nbsp; AgentDeck
</h1>

<p align="center">
  <a href="https://github.com/JinWoong-Jung/AgentDeck/releases/latest"><img src="https://img.shields.io/github/v/release/JinWoong-Jung/AgentDeck?style=flat&color=c8693f&label=release" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/macOS-Apple%20Silicon-161921?style=flat&logo=apple&logoColor=white" alt="macOS, Apple Silicon" />
  <img src="https://img.shields.io/badge/Claude%20Code-c8693f?style=flat" alt="Claude Code" />
  <img src="https://img.shields.io/badge/Codex-7b88ee?style=flat" alt="Codex" />
</p>

<h3 align="center">Claude Code and Codex, side by side, on your own machines.</h3>

<p align="center">
  Run sessions on this Mac or any server you can SSH into. Watch them work, approve commands and edits,<br />
  and let a lead agent hand out work to a team of sub-agents.
</p>

<p align="center">
  <a href="https://github.com/JinWoong-Jung/AgentDeck/releases/latest/download/AgentDeck-mac-arm64.dmg"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/download-dark.svg"><img src="docs/download-light.svg" alt="Download for Mac" height="56"></picture></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/session-dark.png">
    <img src="docs/images/session-light.png" alt="A Claude session waiting for approval to edit a file, with the session list on the left" width="960">
  </picture>
</p>

## Features

<table>
<tr>
<td width="45%" valign="middle">

### Both agents, one app

Pick Claude Code or Codex for each session. Answers, reasoning, command output and plans stream in live, and sessions that need you rise to the top.

Approve commands and edits with a diff preview, then review everything in the changes panel and leave notes on diff lines for any session.

</td>
<td width="55%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/changes-dark.png">
  <img src="docs/images/changes-light.png" alt="A finished session next to the changes panel" width="100%">
</picture>
</td>
</tr>
<tr>
<td width="45%" valign="middle">

### Teams of agents

Group open sessions into a team: one lead, any number of sub-agents, mixing Claude and Codex.

Give the lead a goal and it delegates, sub-agents report back, and you watch the work flow across the canvas. Sub-agents can have their own sub-agents.

</td>
<td width="55%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/team-dark.png">
  <img src="docs/images/team-light.png" alt="Team canvas with a lead agent delegating to sub-agents" width="100%">
</picture>
</td>
</tr>
<tr>
<td width="45%" valign="middle">

### This Mac or any SSH server

Work locally, or open a server from `~/.ssh/config` or `user@host`. The app tunnels over SSH, asks for a password once (Keychain optional), installs AgentDeck on a new server and starts it when it isn't running.

No terminal on the server needed. Sessions keep running after you close the app.

</td>
<td width="55%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/launcher-dark.png">
  <img src="docs/images/launcher-light.png" alt="Server list in the Mac app" width="100%">
</picture>
</td>
</tr>
<tr>
<td width="45%" valign="middle">

### Connect your tools

Notion, Canva, GitHub, Slack, Gmail, Google Drive, Google Docs and LinkedIn, with each one's status for Claude and Codex side by side. Services you connected on claude.ai or ChatGPT are picked up as they are; the rest sign in right from Settings, even when the agents run on a remote server.

Settings also cover new-session defaults, notifications, permission rules, `CLAUDE.md` / `AGENTS.md`, server logs and updates.

</td>
<td width="55%">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mcp-dark.png">
  <img src="docs/images/mcp-light.png" alt="MCP settings with a list of common services" width="100%">
</picture>
</td>
</tr>
</table>

**Also included**

- **Terminal sync**: continue a session in the terminal and it shows up in AgentDeck within seconds. Import existing sessions, or copy a `claude --resume` / `codex resume` command.
- **Live controls**: switch mode, model or effort mid-session, queue messages while it works, interrupt with Esc.
- **Slash commands**: `/compact`, `/context`, skills, `/review` and more, with descriptions.
- **Usage limits**: 5-hour and weekly usage for both plans, with reset times.
- **Quick switcher** (⌘K), macOS notifications, light and dark themes, one-click updates.

Your existing logins and config in `~/.claude` and `~/.codex` are used as-is. History is plain JSON files in `~/.agentdeck`.

## Getting started

1. **Download** [`AgentDeck-mac-arm64.dmg`](https://github.com/JinWoong-Jung/AgentDeck/releases/latest/download/AgentDeck-mac-arm64.dmg) and drag AgentDeck to Applications.
2. **Open it** and pick where to run:
   - **This Mac**: uses the `claude` and `codex` installed on your Mac. Missing CLIs can be installed from Settings → Updates.
   - **SSH server**: add a host, then click **Open**. On a new server, click **Install on server**: the app sets up Node.js (if missing) and AgentDeck there.
3. **Sign in** to Claude and Codex from the account menu (bottom left).

<details>
<summary><b>"AgentDeck can't be opened" on first launch</b></summary>
<br />

The app is not notarized by Apple. Click **Done**, then go to System Settings → Privacy & Security and click **Open Anyway** at the bottom. You only do this once.

</details>

## Server setup

The Mac app installs and starts AgentDeck over SSH, so there is nothing to do on the server. It needs Linux or macOS with `git`, and `curl` or `wget` if Node.js 20+ isn't there. On a shared server it picks a free port.

From Settings → Server you can also keep AgentDeck running across reboots (a systemd user service), and update AgentDeck and the CLIs from Settings → Updates. Steps that need root ask for the sudo password once and don't store it.

<details>
<summary><b>Install by hand instead</b></summary>
<br />

```bash
git clone https://github.com/JinWoong-Jung/AgentDeck.git ~/AgentDeck
cd ~/AgentDeck
npm install && (cd web && npm install) && npm run build
```

</details>

<details>
<summary><b>Configuration</b></summary>
<br />

Set with environment variables or `~/.agentdeck/config.json`.

| Variable | Default | |
|---|---|---|
| `AGENTDECK_PORT` | `8787`, or the next free one | Port |
| `AGENTDECK_CWD` | `~` | Where the folder picker starts |
| `AGENTDECK_HOME` | `~/.agentdeck` | Data folder |
| `CLAUDE_BIN` / `CODEX_BIN` | auto | CLI to use. By default the newest of the installed, updated or bundled copy |

</details>

## Development

```bash
AGENTDECK_FAKE_AGENTS=1 npm run dev:server   # scripted fake agents, no API calls
cd web && npm run dev                        # http://localhost:5173
```

Build the Mac app with `cd desktop && npm install && npm run dist` after `npm run build`. To support another agent, implement `AgentDriver` in [`server/src/adapters/base.ts`](server/src/adapters/base.ts).

<details>
<summary><b>Project layout</b></summary>
<br />

```
shared/types.ts          events and protocol shared by both agents
server/src/
  sessions.ts            session lifecycle, teams, terminal sync
  adapters/claude.ts     Claude Agent SDK → common events
  adapters/codex.ts      codex app-server (JSON-RPC) → common events
  agentconfig.ts         permission rules, CLAUDE.md / AGENTS.md, MCP
web/src/                 React + Tailwind UI
desktop/                 Mac app (Electron): server list, SSH tunnel, bundled server
```

</details>

## Notes

- Codex `app-server` is experimental, so `@openai/codex` is pinned.
- Claude runs on the account logged in on the server. Check Anthropic's current terms on using a claude.ai subscription with third-party tools, or set `ANTHROPIC_API_KEY` to use an API key.
- Don't send to the same session from the terminal and AgentDeck at the same time.
