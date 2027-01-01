# I-Harness

[繁體中文](README.md) · [Download for Windows x64](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-Setup-0.2.1.exe) · [Release notes](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.1) · [Build from source](docs/build.md)

> **Windows x64 · v0.2.1** · [Release notes and downloads](docs/releases/v0.2.1.md#english). The Windows binaries are unsigned. Verify the SHA-256 checksums before installing.

> [v0.2.2-neo-rc.14 draft release notes](docs/releases/v0.2.2-neo-rc.14.md#english) — **Local preview:** After a successful send, attach an image while the turn is still running. Use `Ctrl+Enter` to steer instead of queueing, or queue instead of steering, without typing and deleting text first. The draft covers model requirements and how to check that the Goal panel refreshes automatically for a blocked goal.

I-Harness is an open-source desktop coding agent. Ask the agent to find code, explain how it works or edit a file. View the source and tool results alongside the conversation.

> Open a side chat with `/btw` while your main task runs. The progress panel shows background commands and Computer Use activity. Switch on Team next to Tools for agent-led coordination. [Workbench guide](docs/workbench-interactions.md)

![I-Harness showing the project sidebar, files edited in a turn and a proposed Git diff.](docs/images/workbench.png)

## Get started

### Download v0.2.1 · Windows x64

| Edition | How to run it |
| --- | --- |
| **[Windows installer](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-Setup-0.2.1.exe)** | Choose **English, Traditional Chinese or Simplified Chinese** on the first screen. Open I-Harness from the Start menu after setup. |
| [Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/I-Harness-0.2.1-windows-x64-portable.zip) | Extract the entire archive into a new directory and run `I-Harness.exe`. Keep the `resources` folder beside it. |

[SHA-256 checksums](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/SHA256SUMS.txt) · [Release manifest](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.1/release-manifest.json) · [All versions](https://github.com/ivankwanpn/I-harness/releases)

Both editions include Node.js and the desktop runtime. A fresh profile starts in the language you chose during setup. Change it under **Settings → Appearance and theme**. Your explicit choice takes precedence, including after a reinstall. A fresh portable profile defaults to Traditional Chinese.

**Upgrading from 0.2.0 or a 0.2.1 release candidate?** Finish active tasks and quit I-Harness from the system tray. Run Setup in your existing installation directory. For the portable edition, extract the ZIP into a new folder. [Upgrade instructions](docs/releases/v0.2.1.md#english)

> **Coming from 0.1.x?** Keep the two versions in separate directories. The new installer leaves the old app in place. This release does not import legacy conversations. Keep [v0.1.18](https://github.com/ivankwanpn/I-harness/releases/tag/v0.1.18) for those sessions. The Windows build is unsigned.

### Open a project

1. **Open a project.** Launch I-Harness and choose **Projects → Create** to name a project and add its source folders. You can also select **Open workspace** in the sidebar to add a single folder. All settings are available before you choose a folder.
2. **Connect a model.** Under **Settings → Providers and models**, add an API connection, then enter a model ID or fetch the list and add your selection. Use **Edit** beside an API model to change its ID, name, context window, or output limit. For a subscription, open **Settings → Coding Plans**, continue with ChatGPT and add the available models to the picker. Choose a model beside the message box.
3. **Start a chat.** Click **New chat** in the sidebar or **Start a new chat** beside a project. Either opens a regular chat immediately. The agent starts in the primary folder and reads the files on disk, including uncommitted changes.
4. **Review writes.** New regular chats default to **Require approval**. The agent can read and search the primary folder and other sources still linked to this chat. It can update to-dos and shared task progress without asking. It asks before editing files or running commands.

With approval, the agent can create files, including missing parent directories inside the workspace, or replace an exact, unique match in a file. Existing files and directories are never overwritten. Files must be UTF-8 and no larger than 2 MiB. Before editing, the tool checks that the file still matches the version it read. **Changes go straight to disk. There’s no separate step to apply them.**

**Git is an optional external tool.** You can read and edit files without it. If Git is available and the primary folder is a repository root, the model can use `read_git_changes` to check Git status or inspect staged or unstaged diffs. In Review, switch between Status, Unstaged and Staged. The Git menu in the terminal inserts common commands for you to check before pressing Enter. Regular chats do not automatically initialize a repository, stage changes, create branches or Git proposals, or make commits.

You can still review and apply existing Git proposals. Older read-only chats stay read-only. To start an isolated proposal, use `ih-neo ask --propose` with a new session ID in the CLI. You can switch projects in the same window and manage sources or archive chats under **Settings → Projects and workspaces**.

### Try a task with a measurable result

> Find where this project calculates cache hit rate. Check whether it distinguishes zero reported hits from a missing cache count. If it treats them the same, make the smallest fix and add a test. Tell me which files changed and what remains unverified.

Expand the activity in a reply to see which files the agent read and which tools it used. If you run background tests on a Git proposal, you can keep chatting while they run. The job receipt records the tested revision and result. Isolated project tests on Windows require WSL2 and a Linux Node.js executable. See the [build and test guide](docs/build.md).

## Working with the agent

- **Long conversations.** Steer the current turn, queue another request or branch from a message. Goals track progress and budgets across turns.
- **Side-by-side review.** Keep files, diffs, tasks and sources in tabs alongside your conversation. Hover over the ring next to the model for context usage or click for a detailed view.
- **Team collaboration.** Enable Team next to Tools in the title bar. Describe the goal and let the main agent delegate work. Use the team icon above the conversation to see members, shared tasks and reports. Choose role models and reasoning effort under **Settings → Agent preferences**.
- **Tools and extensions.** Type `/` for commands or `@` to reference a file. Manage skills, MCP servers and language services in Settings, and review the pinned versions and grants of plugin catalog entries. Catalog plugins are not installed, loaded or executed automatically; approved plugin scripts run only when you manually run isolated verification in a proposal workspace. The desktop supports English, Traditional Chinese, Simplified Chinese, and light and dark themes.

## Models and usage

Choose from OpenAI Responses, OpenAI-compatible Chat Completions, Anthropic Messages, Google Gemini API and AWS Bedrock Converse. Model availability, limits and capabilities depend on the service you connect. The ChatGPT/Codex subscription connection uses one account at a time. Gemini uses the standard API.

**Settings → Usage statistics** shows input, cached input, uncached input and output tokens by provider, model, session and date. Requests with missing cache data are marked separately. Inspect individual attempts and retries, or supply your API pricing for cost estimates.

Developers can opt in to a real, chargeable DeepSeek validation of the production Desktop host with `pnpm audit:deepseek-live`; normal tests and CI never call it. It requires `DEEPSEEK_RESPONSES_API_KEY`, uses only OS-temporary workspaces and provider state, sends no forced tool choice, and writes sanitized evidence on request. See [opt-in live DeepSeek validation](docs/live-deepseek.md) for flows, bounds, cost accounting and privacy rules.

<details>
<summary>View the usage dashboard</summary>

![Example usage dashboard with cache hits, misses, missing reports and daily output.](docs/images/usage.png)

</details>

## Permissions and data

The shield beside the message box offers **Require approval**, **Delegate approval** and **Full access**. The host rechecks pending actions when you switch modes. It also checks access before queued messages or the next Goal round start. Open **Chat permissions** to check the current scope or revoke remembered approvals. **Delegate approval** sends eligible actions to the model selected under **Settings → Agent preferences**. The reviewer receives a limited set of your instructions, the scope and the proposed arguments, which can include code or commands. Charges may apply. If the host cannot verify the review, it asks you to decide.

**Full access skips per-call approval for enabled file editing, command and computer control tools.** Commands run without a sandbox under your operating system account and can access files outside the workspace and use the network. Reverting a Git proposal cannot undo direct changes made by commands. Computer control still requires separate consent for applications and system input. A confirmation from an older version does not cover this wider scope. Confirm it once for each chat. After a restart, the desktop app verifies the saved confirmation for the original workspace and chat before restoring access. Switch modes to revoke it. Processes already started may continue. [Approvals, revocation and background commands](docs/sandbox-and-approval.md#完整存取權與執行中切換)

Sessions and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`, so existing connections on this machine may be reused. Set `IH_CONFIG_DIR` before launch for a separate provider configuration. If the workspace contains Neo’s private state or settings directory, open a narrower project folder to use agent commands and Git features that inspect the whole directory. Remote models may receive your messages, applicable `AGENTS.md` instructions, attachments and code returned by tools.

## Contributing

Read the [build guide](docs/build.md) and [package index](docs/neo-package-roles.md). When [reporting an issue](https://github.com/ivankwanpn/I-harness/issues/new), include the version shown in About I-Harness, your operating system, the model protocol and steps to reproduce. Remove credentials, sign-in details and private project data first.

[Windows setup and removal](apps/desktop/installer/README.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES)
