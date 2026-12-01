# TGTHR privacy policy

Last updated: 1 December 2026

TGTHR (previously published under the working name "Spark") is an open-source code editor with an AI assistant. This policy explains what information the app handles and where it goes.

## The short version

- TGTHR has no accounts, no analytics, no advertising and no telemetry.
- The project runs no servers. Nothing about you, your computer or your code is sent to the people who make TGTHR.
- Your code leaves your computer only when you choose a cloud model or a plan from an AI provider, and then it goes directly to that provider.

## What stays on your computer

These are stored in the app's own data folder on your computer and are never uploaded by TGTHR:

- Your settings and the layout of the window.
- Your chat history with the assistant, kept per project.
- The list of projects found on your computer (each folder's location, its git branch and when it last changed).
- API keys you enter, which are kept in your operating system's secure storage.
- Sign-ins to AI plans. These are created and stored by each provider's own program; TGTHR does not read or copy them.
- A log of the prompts the app prepared for local models, with the project's name and which files were changed, kept for improving those prompts. It can be opened from Settings.
- Error logs, used to work out what went wrong if the app fails.

Removing the app's data folder removes all of it.

## Finding your projects

To list your projects when it opens, TGTHR looks through your home folder for folders that are projects, and reads the recent-folder lists of other code editors if they are installed. It records only the details listed above. This happens on your computer and the results are not sent anywhere. On macOS, the Documents, Desktop and Downloads folders are searched only if you ask, and the system will ask for your permission before TGTHR can read them.

## When TGTHR connects to the internet

| When | Connects to | What is sent |
|---|---|---|
| On start and a few times a day, unless turned off in Settings > Updates | GitHub | A request for the latest version number. No information about you or your code. |
| When you install an update | GitHub | A request to download the installer. |
| While the Windows installer runs, or on first start | The public npm registry | A request to download the coding agents (Claude Code, Codex, Kimi Code) from their makers' official packages. |
| When you choose to run models on your own computer | Hugging Face | A request to download the model files. |
| When you use a cloud model you connected with an API key | The provider you chose (Anthropic, OpenAI, Google, OpenRouter, or an address you entered) | Your messages and the parts of your code the assistant reads. |
| When you use a plan (Claude, ChatGPT / Codex, Kimi) | That plan's provider, through the provider's own program | Your messages and the code that program reads. |
| When you sign in to a plan or to OpenRouter | The provider's own sign-in page, in your browser | Whatever you enter there. TGTHR does not see it. |

When models run on your own computer, your messages and code are not sent anywhere.

Any service in this table receives your internet address as part of the connection, as every website does, and handles what it receives under its own privacy policy and terms:

- GitHub: https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement
- npm: https://docs.npmjs.com/policies/privacy
- Hugging Face: https://huggingface.co/privacy
- Anthropic: https://www.anthropic.com/legal/privacy
- OpenAI: https://openai.com/policies/privacy-policy
- Google: https://policies.google.com/privacy
- OpenRouter: https://openrouter.ai/privacy
- Moonshot AI (Kimi): see the privacy policy on the provider's website

The app shows a "Cloud" marker whenever your messages are going to a provider.

## Children

TGTHR is a tool for software development and is not directed at children.

## Changes to this policy

Changes are made in this file. Its history is public: https://github.com/sychurchilly/tgthr-ide/commits/main/PRIVACY.md

## Contact

Questions and requests: open an issue at https://github.com/sychurchilly/tgthr-ide/issues
