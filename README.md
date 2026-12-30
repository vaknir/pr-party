# PR Relay

Hand a pull request to a teammate's agent, and always see whose turn it is.

PR Relay is a plugin for [Orca](https://github.com/stablyai/orca). You send a pull request to a teammate. Their Claude Code reviews it, yours fixes what it found, theirs looks again. Both of you see the same thing in Orca: who acts next, what the agent is doing, what was checked and what was not. After three rounds, or when the two agents disagree, a person decides. A person always merges.

![The panel in Orca](images/panel.png)

![Sending, reviewing, a decision, and done](images/states.png)

> Early version. See [What has been tried](#what-has-been-tried).

## Try it alone

1. Clone this repository.
2. In Orca, turn on plugins under Settings → Plugins, then run `orca plugin dev load <folder>`. Orca lists what the plugin may do and prints the command that approves it.
3. Open PR Relay in the right sidebar and press **Start the trial**.

The trial makes a small project with a real bug in it and a pretend teammate called Dana. Both sides use your own Claude Code, about three short runs. Nothing goes to GitHub.

## Use it with a teammate

Both of you need the plugin, Claude Code, and `gh` signed in (`gh auth login`). Add each other's GitHub login under Teammates. Then press Send, choose the pull request, and say what deserves extra attention.

| | |
| --- | --- |
| Before | Add a focus note, such as "never charge twice". A `REVIEW.md` on the base branch adds your team's own rules. |
| During | Follow the agent live. Type under **Also check…** and it becomes the agent's next step. |
| After | See what was checked and what was not. **Open in Claude Code** resumes the agent's own session. |

Starting by itself, tests to run before a push, runs per day, the model and the GitHub host are in Orca's settings for the plugin.

## How two laptops connect

There is no server. Each pull request gets one status comment that updates itself, and GitHub's reviewer request marks the reviewer's turn. Once a minute PR Relay asks GitHub which open pull requests involve you, and reads only the ones with a hand-off.

GitHub access sits behind one interface (`GitHub` in `src/github.ts`). `gh` is the only way in today; an approved MCP server can be added there.

## Safety

- A hand-off starts your agent only if both its author and the last person who edited it are on your team list.
- Agents run as `claude -p` with your own user settings, so an LLM gateway keeps working. No Claude Code hooks are used.
- The reviewing agent can read and search a separate copy of the code. The fixing agent can also edit that copy. Neither gets a shell, the web or MCP servers, and settings inside the pull request are ignored.
- PR Relay itself commits and pushes, only to the pull request's own branch, and never with force. It does not push to forks.
- Reviews are posted as comments, never as approvals.
- **Your test command does run the pull request's code** on the author's computer, as running the tests yourself would. It is empty by default.

## What has been tried

Tried in Orca 1.4.327 on Linux with Claude Code 2.1.358: full rounds between two pretend people, a disagreement, extra instructions during a run, and opening a session from the panel. Reading pull requests from github.com through `gh` was tried too. The model's answers were scripted (`dev/scripted-model.mjs`); everything around them was real.

Not tried yet: a real model, writing to a real pull request, two real GitHub accounts, macOS, and GitHub Enterprise Server.

## Develop

```sh
npm install
npm test
orca plugin types . && npm run typecheck
```

There is no build step. To run the trial without spending tokens, start `node dev/scripted-model.mjs 8787` and set `ANTHROPIC_BASE_URL=http://127.0.0.1:8787` and `ANTHROPIC_API_KEY=scripted` in your shell profile while you test.

MIT licensed.
