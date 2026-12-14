# I-Harness

[繁體中文](README.md) · [Download for Windows x64](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-Setup-0.2.0.exe) · [Release notes](https://github.com/ivankwanpn/I-harness/releases/tag/v0.2.0) · [Build from source](docs/build.md)

I-Harness is an open-source desktop coding agent. Start with a question about a local project, ask the agent to make a change in a separate Git proposal, and review the diff alongside the conversation. You choose which files to apply to your working tree.

![I-Harness showing the project sidebar, files edited in a turn and a proposed Git diff.](docs/images/workbench.png)

## Get started

### Download v0.2.0 · Windows x64

| Edition | How to run it |
| --- | --- |
| **[Windows installer](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-Setup-0.2.0.exe)** | Choose **English, Traditional Chinese or Simplified Chinese** on the first screen. Open I-Harness from the Start menu after setup. |
| [Portable ZIP](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/I-Harness-0.2.0-windows-x64-portable.zip) | Extract the entire archive into a new directory and run `I-Harness.exe`. Keep the `resources` folder beside it. |

[SHA-256 checksums](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/SHA256SUMS.txt) · [Release manifest](https://github.com/ivankwanpn/I-harness/releases/download/v0.2.0/release-manifest.json) · [All versions](https://github.com/ivankwanpn/I-harness/releases)

Both editions include Node.js and the desktop runtime. A fresh profile starts in the language you chose during setup. Change it under **Settings → Appearance and theme**. Your explicit choice takes precedence, including after a reinstall. A fresh portable profile defaults to Traditional Chinese.

**Already using 0.2.0?** This update keeps the version number and filenames. Download a fresh copy and verify the checksum. Close I-Harness before running the new installer. For the portable edition, extract the ZIP into a new folder. [Release notes and upgrade instructions](docs/releases/v0.2.0.md#english)

### Open a project

1. **Open a project.** Launch I-Harness and choose **Projects → Create** to name a project and add its source folders. You can also select **Open workspace** in the sidebar to add a single folder. All settings are available before you choose a folder.
2. **Connect a model.** Under **Settings → Providers and models**, add an API connection, then enter a model ID or fetch the list and add your selection. Use **Edit** beside an API model to change its ID, name, context window, or output limit. For a subscription, open **Settings → Coding Plans**, continue with ChatGPT and add the available models to the picker. Choose a model beside the message box.
3. **Choose your starting point.** Create a read-only conversation to explore the files on disk. To edit, start a Git proposal. Proposals require Git and start from the current `HEAD`, so uncommitted edits stay out of the snapshot.
4. **Review the changes.** Open the changed files below a reply or inspect the diff in the review tab. Select files, preview the result and confirm before applying a proposal to the working tree.

A project can have multiple source folders. New chats start in the primary folder and can use other sources according to the chat’s permissions. Git proposals are separate for each repository. Choose the source in the review tab before applying changes. You can switch projects in the same window and manage the same list under **Settings → Projects and workspaces**.

> **Coming from 0.1.x?** Keep the two versions in separate directories. The new installer leaves the old app in place. This release does not import legacy conversations. Keep [v0.1.18](https://github.com/ivankwanpn/I-harness/releases/tag/v0.1.18) for those sessions. The Windows build is unsigned.

### Try a task with a measurable result

> Find where this project calculates cache hit rate. Write a test that distinguishes zero reported hits from a missing cache count, then make the smallest fix. Tell me which commit was tested and what remains unverified.

You can keep talking while tests run in the background. The job receipt records the tested revision and result. Isolated project tests on Windows require WSL2 and a Linux Node.js executable. See the [build and test guide](docs/build.md).

## Working with the agent

- **Long conversations.** Steer the current turn, queue another request or branch from a message. Goals track progress and budgets across turns.
- **Side-by-side review.** Keep files, diffs, tasks and sources in tabs alongside your conversation. Hover over the ring next to the model for context usage or click for a detailed view.
- **Team roles.** Pick a model and reasoning effort independently for architecture, editing suggestions, tests, review and diagnosis. To delegate read-only work, choose the mode that asks before writes and execution, then start a new turn. Approval covers all tasks in the request. Check the models and possible charges before accepting.
- **Tools and extensions.** Type `/` for commands or `@` to reference a file. Manage skills, plugins, MCP servers and language services in Settings. The desktop supports English, Traditional Chinese, Simplified Chinese, and light and dark themes.

## Models and usage

Choose from OpenAI Responses, OpenAI-compatible Chat Completions, Anthropic Messages, Google Gemini API and AWS Bedrock Converse. Model availability, limits and capabilities depend on the service you connect. The ChatGPT/Codex subscription connection uses one account at a time. Gemini uses the standard API.

**Settings → Usage statistics** shows input, cached input, uncached input and output tokens by provider, model, session and date. Requests with missing cache data are marked separately. Inspect individual attempts and retries, or supply your API pricing for cost estimates.

<details>
<summary>View the usage dashboard</summary>

![Example usage dashboard with cache hits, misses, missing reports and daily output.](docs/images/usage.png)

</details>

## Permissions and data

Change the approval mode from the shield beside the message box while a turn is running. The host rechecks pending operations and checks queued requests and the next Goal round before they start. Revoking access may leave processes that have already started running. Open **Chat permissions** from this menu to inspect sandbox and proposal scope or revoke remembered approvals. Select the model for delegated approval separately under **Settings → General**.

**Full Access allows local commands to use your operating system account, change files inside or outside the workspace and access the network.** Confirm it in the desktop prompt for the current conversation and window. Reverting a proposal cannot undo direct command effects.

Sessions and desktop preferences default to `~/.ih-neo`. Provider settings default to `~/.i-harness`, so existing connections on this machine may be reused. Set `IH_CONFIG_DIR` before launch for a separate provider configuration. Remote models may receive your messages, applicable `AGENTS.md` instructions, attachments and code returned by tools.

## Contributing

Read the [build guide](docs/build.md) and [package index](docs/neo-package-roles.md). When [reporting an issue](https://github.com/ivankwanpn/I-harness/issues/new), include the version shown in About I-Harness, your operating system, the model protocol and steps to reproduce. Remove credentials, sign-in details and private project data first.

[Windows setup and removal](apps/desktop/installer/README.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES)
