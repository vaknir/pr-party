# PR Party

Hand a pull request to a teammate's agent, and always see whose turn it is.

PR Party is a free, open source plugin for [Orca](https://github.com/stablyai/orca). You send a pull request to a teammate. Their Claude Code reviews it, yours fixes what it found, theirs looks again. Both of you see the same thing in Orca: who acts next, what the agent is doing, what was checked and what was not. After three rounds, or when the two agents disagree, a person decides. A person always merges.

![Orca with the PR Party panel: a pull request ready to merge](images/panel.png)

![Sending a pull request, the review, and the fix](images/round.png)

> Early version. See [What has been tried](#what-has-been-tried).

## Try it alone

1. Clone this repository.
2. In Orca, turn on plugins under Settings → Plugins, then run `orca plugin dev load <folder>`. Orca lists what the plugin may do and prints the command that approves it.
3. Open PR Party in the right sidebar and press **Start the trial**.

The trial makes a small project with a real bug in it and two pretend teammates, Dana and Omer. All sides use your own Claude Code, about three short runs, or five with both reviewers. Nothing goes to GitHub.

## Use it with a teammate

### Both of you

In Orca, open Settings → Plugins, press **Turn on plugins**, then **Add plugin** → **From a Git URL…** and paste `https://github.com/vaknir/pr-party`. Approve what Orca lists. Once PR Party is in Orca's plugin browser, you can install it from there instead.

PR Party uses the GitHub login that `gh` and Git already have on your computer. If one is missing or has expired, the panel says so, with the command that fixes it.

Both of you need write access to the repository the pull request is in, and have to accept GitHub's invitation first.

### Updates

Installed from the plugin browser: Orca updates it by itself. Installed from the Git URL: Settings → Plugins → PR Party → **Check for update** brings the newest release; add `#main` to the URL to follow every change instead. Loaded from a folder: `git pull` in that folder, and Orca reloads it by itself. Keep only one of the two, or both copies look for work.

### Coming from PR Relay

PR Party was called PR Relay until version 0.8. Orca treats the new name as a new plugin: remove PR Relay, then install PR Party. Your settings start fresh, so choose the GitHub host or MCP server again, and accept each teammate once more. Pull requests you already sent continue, also with a teammate who still has PR Relay 0.5 or later. Do not keep both installed, or both start agents. The folder `.pr-relay` in your home folder can be deleted.

### A first test

One of you makes a small private repository with the trial's bug in it, from a clone of PR Party (needs Node 22.18 or later):

```sh
node dev/test-repo.mjs ~/party-test
cd ~/party-test
gh repo create party-test --private --source . --push
git push -u origin retry-payments
gh pr create --head retry-payments --fill
```

Invite the other person under Settings → Collaborators on GitHub. When they have accepted:

1. **Author:** open **Send a pull request**, choose "Retry failed card payments", type your teammate's GitHub username, write what deserves extra attention, press **Send to …**. A pull request you just opened can take a minute to appear; **Refresh**, at the top of every page, looks right away.
2. **Reviewer:** within a minute or two the panel asks "Accept from …?". Press **Accept**, once per person. From then on your agent starts by itself whenever Orca is running.
3. **Author:** when the review is in, your agent fixes, commits and pushes by itself, and the turn goes back.
4. Both of you see "Ready for … to merge", or "Your call" if the agents need a person.

### "No open pull requests found"

The page says which account and which GitHub it looked at. If that is not where your pull request is, press **Change GitHub**. PR Party also lists pull requests assigned to you, and those Copilot opened for you.

A pull request can still be missing: GitHub's search lags behind by a minute or so, a login may not reach every organization, and another agent's account may have opened it. Paste its link under **Pull request** and press **Add**. If you send one that somebody else opened, your agent pushes its fixes to that branch.

### Change or add a reviewer

Under **Reviewers** on a pull request you sent:

- **Change** hands the review to somebody else. They take over the findings that are still open, and the earlier reviewer's agent stops.
- **Add** brings in another reviewer, up to five. All agents review at the same time. Your agent waits for everybody, then fixes everything in one go. The pull request is done when nobody has anything left.
- **Remove** takes somebody off, for example when they never answer.

Each reviewer shows as not started, reviewing or finished, and **Steps** lists what happened and when. If somebody has not started, or not finished, after two hours, PR Party tells you once. The hours are a setting; 0 turns it off.

Everybody on the pull request needs version 0.5 or later, under the old name or the new one.

### What "Ready to merge" means

The agents being done is not enough. PR Party says "Ready for … to merge" only when, for the newest commit:

- every reviewer's agent has looked at it and has nothing left to raise,
- every check has passed, and those the branch requires have really run,
- it merges into its base without a conflict.

**A check fails:** the author's agent gets the relevant part of the log and fixes the cause, and the reviewers look at the change. After two tries it asks the author. It also asks, without running an agent, when the same check fails on the base branch too, or when the log cannot be read. If the check passes when you run it again, the pull request becomes ready by itself.

**It conflicts:** the author is asked, and can let their agent merge the base branch and resolve it.

**Nothing to read:** with no checks at all it says so. If PR Party may not read the checks, it never says ready, and asks you to look.

### When two pull requests collide

PR Party compares your open pull requests with everything else that is open in the same repository, every five minutes and on **Refresh**. No agent and no tokens are used.

- **Will conflict:** a trial merge with Git found a real conflict. You get one notification per pair, and which one to merge first: the one that avoids the conflict if there is such an order, else the one that is ready, then the bigger one, then the older one.
- **Same function changed:** Git can merge both, but both change the same function. This is only listed, without a notification. PR Party does not claim that they break together; test them together.

Press **Warnings** next to the list to choose between a notification, only the list, or off. It is in the plugin's settings too. Off also stops the comparing. "Ready to merge" always checks for conflicts with the base branch.

Pull requests built on top of each other are left out. The comparison needs a copy of the repository on your computer: a project in Orca, or one PR Party has already worked in. It never downloads one for this. It needs Git 2.38 or later.

### On every pull request

| | |
| --- | --- |
| Before | Add a focus note, such as "never charge twice". A `REVIEW.md` on the base branch adds your team's own rules. |
| During | Follow your own agent live. Type under **Also check…** and it becomes the agent's next step. |
| After | See what was checked and what was not. **Open in Claude Code** resumes your agent's own session. |

Starting by itself, tests to run before a push, runs per day, the model and the GitHub host are in Orca's settings for the plugin.

## How two laptops connect

There is no server. Each pull request gets one status comment that updates itself, kept by the author's PR Party, and one short comment per reviewer, kept by theirs. So two laptops never overwrite each other. GitHub's reviewer request marks the reviewer's turn. Once a minute PR Party asks GitHub which open pull requests involve you, and reads only the ones with a hand-off.

### Through an MCP server instead of `gh`

Some companies only let tools reach GitHub through their own MCP server. In the panel, press **Change** next to "Reads GitHub through gh". PR Party then asks each MCP server in your Claude Code settings for its list of tools, which starts the ones that are commands, and selects the one that has the GitHub tools. You confirm with **Use …**, and it stays chosen. Each server only ever gets its own key. If none fits, each says what it lacks. PR Party reads the list of tools, matches them to the things it needs, and shows the matches so you can correct them. If something necessary is missing it says what, and never falls back to `gh`.

- PR Party calls the server directly, without Claude, so checking costs no tokens. Ask whether your company allows programs other than Claude Code to use it.
- It can use a server that starts with a command, or one at a web address with a key in your Claude Code settings. It cannot sign in through a browser yet, and does not touch Claude Code's own sign-in.
- Git still fetches and pushes with your own Git login.
- MCP servers usually cannot say who last edited a comment. PR Party then waits for you to press Start each time, unless you turn on "Start even if the last editor is unknown" in its settings.

## Safety

- A hand-off starts your agent only if both its author and the last person who edited it are people you accepted or sent a pull request to. They are listed in the plugin's settings.
- Agents run as `claude -p` with your own user settings, so an LLM gateway keeps working. No Claude Code hooks are used.
- The reviewing agent can read and search a separate copy of the code. The fixing agent can also edit that copy. Neither gets a shell, the web or MCP servers, and settings inside the pull request are ignored.
- PR Party itself commits and pushes, only to the pull request's own branch, and never with force. It does not push to forks.
- Logs of failed checks go to the author's agent as evidence, marked as untrusted. They are never copied into the pull request.
- Reviews are posted as comments, never as approvals.
- **Your test command does run the pull request's code** on the author's computer, as running the tests yourself would. It is empty by default.

## What has been tried

Tried in Orca 1.4.327 on Linux with Claude Code 2.1.358: full rounds between two pretend people, rounds with two reviewers at the same time, waiting for a check that really ran, a disagreement, extra instructions during a run, and opening a session from the panel. Reading pull requests from github.com through `gh` was tried too. A full round also ran through GitHub's official MCP server, in front of a pretend GitHub. The model's answers were scripted (`dev/scripted-model.mjs`); everything around them was real.

Failed checks and conflicts were tried in the tests, with real Git and pretend checks, not on GitHub. Finding collisions was tried on the 34 pull requests of a real repository.

Not tried yet: a real model, writing to a real pull request, two real GitHub accounts, macOS, and GitHub Enterprise Server.

## Develop

```sh
npm install
npm test
orca plugin types . && npm run typecheck
```

There is no build step. To run the trial without spending tokens, start `node dev/scripted-model.mjs 8787` and set `ANTHROPIC_BASE_URL=http://127.0.0.1:8787` and `ANTHROPIC_API_KEY=scripted` in your shell profile while you test.

MIT licensed.
