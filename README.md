<img src="assets/icon-256.png" width="88" alt="TGTHR logo">

# TGTHR

A minimal code editor with an AI assistant that can run entirely on your own computer, or use a cloud model when the computer is not powerful enough.

TGTHR was first published under the working name "Spark".

## What it does

- **Your projects, already there:** the first time TGTHR opens it lists the projects it found on the computer, most recently changed first.
- **Familiar layout:** an icon rail (files, search, source control, settings), the path above the open file, Problems, Output and Terminal in the bottom panel, and the branch, problem counts, line and language in the status bar.
- **Menus:** File, Edit and View, with Save, Save All, Revert File and Revert File to Last Commit where you expect them (in the menu bar on macOS).
- **Source control:** see what changed since the last commit, compare a file with it, choose which files to commit, revert a file, and pull and push, using the git already on your computer.
- **Editor:** file tree, tabs, split view, terminal, project search, light and dark themes.
- **Assistant:** describe a change in plain words; the assistant reads the project and edits the files while you watch. Every change can be undone, per file or back to any earlier message.
- **Local models:** on a computer with enough GPU memory, TGTHR runs three models itself with [llama.cpp](https://github.com/ggml-org/llama.cpp): an orchestrator that rewrites your message into a clear prompt, a coder that does the work, and a small model for autocomplete. Nothing leaves the machine. The setup screen checks the computer and offers the sets it can run:
  - **Swift** (about 28 GB of GPU memory): Devstral Small 2 as the coder. Quicker per task.
  - **Thorough** (about 32 GB): Inkling 2 Mini as the coder with a 32K context. Checks its own work, slower per task.
- **Cloud models:** on any other computer, or whenever you choose, TGTHR uses a provider you connect: Anthropic, OpenAI, Google Gemini, OpenRouter, or any OpenAI-compatible address. Keys are stored in the operating system's secure storage.
- **First-run check:** on first launch TGTHR measures the computer and tells you whether it can run the local models.

## Install

**The quick way.** One command installs the newest version for your computer.

Windows (in PowerShell):

```
irm https://raw.githubusercontent.com/sychurchilly/tgthr-ide/main/install.ps1 | iex
```

macOS and Linux (in Terminal):

```
curl -fsSL https://raw.githubusercontent.com/sychurchilly/tgthr-ide/main/install.sh | sh
```

Each one downloads the right file, checks it against the checksum published with the release, and puts the app in place. Installed this way, Windows and macOS do not show their "unknown developer" warnings. The scripts are short and you can read them first: [install.ps1](install.ps1), [install.sh](install.sh).

**Or download it yourself.** Download the installer for your system from the [Releases](../../releases) page.

| System | File |
|---|---|
| Windows (Intel/AMD) | `TGTHR-Setup-<version>-win-x64.exe` |
| Windows (Arm) | `TGTHR-Setup-<version>-win-arm64.exe` |
| macOS (Apple Silicon) | `TGTHR-<version>-mac-arm64.dmg` |
| macOS (Intel) | `TGTHR-<version>-mac-x64.dmg` |
| Linux (x64) | `TGTHR-<version>-linux-x86_64.AppImage` |

The installers are **not code-signed yet**, so your system will warn you:

- **Windows:** "Windows protected your PC" → More info → Run anyway.
- **macOS:** the first time, macOS refuses to open it. Go to System Settings > Privacy & Security, scroll to the message about TGTHR, and choose Open Anyway. If macOS says the app is damaged, run `xattr -cr /Applications/TGTHR.app` in Terminal.
- **Linux:** make the file executable (`chmod +x`) and run it.

## Status

Early and changing quickly. Local models have been tested on one machine (Windows on Arm with an NVIDIA GPU). The cloud providers were built against their published APIs; only the OpenAI-compatible path has been exercised end to end, against a local stand-in service. The macOS build has been installed and used by the author; the Linux build is produced automatically and has not been run by the author.

## Privacy

- In local mode nothing is sent anywhere.
- In cloud mode your messages, and the parts of your code the assistant reads, are sent to the provider you chose. The app shows a "Cloud" marker whenever this is the case.
- Usage figures are the token counts the provider returns. A cost is shown only when the provider itself reports one.
- The app checks this repository's Releases page for a newer version on start. This can be turned off in Settings > Updates.
- The three coding agents (Claude Code, Codex, Kimi Code) are downloaded from the public npm registry: by the Windows installer while it runs, and otherwise the first time TGTHR starts. Nothing about you or your code is sent to get them.
- Model files for running on your own computer are downloaded from Hugging Face when you choose that option.
- To list your projects when it opens, TGTHR looks through your home folder for folders that are projects (ones holding a `.git` folder or a project file such as `package.json`), and reads the recent-folder lists of VS Code, Cursor and similar editors if they are installed. It records only each folder's location, its git branch and when it last changed. The list is kept in TGTHR's settings file on your computer and is not sent anywhere. On macOS, Documents, Desktop and Downloads are searched only if you choose "Find more projects", because the system asks for permission first.

## Build from source

```
npm ci
node scripts/fetch-llama.js win x64     # or: win arm64, mac arm64, mac x64, linux x64
npx electron-builder --win --x64
```

`npm start` runs the app without packaging it (it then expects llama.cpp in `~/llama.cpp`).

## Licence

TGTHR is open source under the [MIT licence](LICENSE).

TGTHR also fetches three coding agents from their makers' own official packages (Claude Code, Codex and Kimi Code), during installation on Windows and on first start elsewhere. Those are separate programs under their makers' terms. They are not part of TGTHR's source and are not inside the installer.

## Code signing policy

The Windows installers are not signed yet. An application for free signing for open-source projects is planned; once it is in place, this is the policy that applies.

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org)

- **What is signed:** only installers built from this repository's source by the [Build installers](.github/workflows/build.yml) workflow on GitHub's own build machines. Nothing built on a personal computer is signed.
- **Committers and reviewers:** [@sychurchilly](https://github.com/sychurchilly). Changes from anyone else arrive as pull requests and are reviewed before they are merged.
- **Approvers:** [@sychurchilly](https://github.com/sychurchilly). Every release is approved by hand before it is signed.
- **Privacy policy:** see [Privacy](#privacy) and the full [privacy policy](PRIVACY.md). TGTHR will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it, with these exceptions, none of which sends anything about you or your code: it asks GitHub for the latest version number (this can be turned off in Settings > Updates), and it downloads the three coding agents from the public npm registry during installation or on first start.

## Installed agents

TGTHR can hand a request to the coding agent for a plan you already pay for: Claude, ChatGPT / Codex or Kimi. Pick one from the model menu in the message box. A connected plan opens to show the models and thinking levels your account offers, and you can switch between them there. TGTHR starts the program you installed, talks to it with the [Agent Client Protocol](https://agentclientprotocol.com), and shows its messages, edits and permission requests. The agent uses your own account and plan; TGTHR never sees or stores your login. TGTHR keeps these sign-ins apart from any the same tools have elsewhere on the computer: a new installation always starts signed out, and you connect each plan yourself. Running the installer again, including to move to a newer version, counts as a new installation and signs you out; updating from Settings > Updates keeps you signed in. Changes it makes can be reviewed, kept or undone like any other.

## Opening TGTHR on macOS and Linux

The builds are not signed yet, so each system asks before running them the first time.

- **macOS:** open the disk image and drag TGTHR to Applications. The first time, macOS will refuse to open it. Go to System Settings > Privacy & Security, scroll to the message about TGTHR, and choose Open Anyway.
- **Linux:** make the AppImage runnable (`chmod +x TGTHR-*.AppImage`). It needs `libfuse2`, and `curl` for downloads. On Ubuntu 24.04 and later, start it with `--no-sandbox` if it stops with a sandbox error.

## Tests

`npm test` runs the regression checks in `tests/`. They cover change tracking and undo with a stand-in agent, so they need no account.
