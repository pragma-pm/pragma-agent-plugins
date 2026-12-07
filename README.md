# Pragma agent plugins

Plugins that make agents track their work in [Pragma](https://pragma.pm): the task they are on, the time it took, the requirement or issue it answers. One folder per agent harness; Claude Code first.

```
claude plugin marketplace add pragma-pm/pragma-agent-plugins
claude plugin install pragma@pragma.pm
```

Then, in a session opened in the directory to track (a code repository, a client's folder, any folder of work): `/pragma:setup`.

## Claude Code: the `pragma` plugin

What a tracked session looks like:

- Before the agent changes a file, it pins a Pragma task: it finds the requirement or issue the work answers, creating one only when the work reaches a lasting state, finds or creates a task under it (or alone, for work with no such state), assigns you, moves the task to *in progress*. A file change while nothing is pinned is refused once.
- Housekeeping stays out of Pragma: pruning worktrees, clearing caches, any chore normal use undoes. Nobody would look for it in six months, so it gets no requirement, no task, no time entry; done while a task is pinned, its minutes go to that task.
- When the task is done, the agent logs the time you spent, as the hooks timed the session, and closes the task. A close without a time entry, or with unlogged minutes beyond a small slack, is refused once with the minutes computed. Time owed to a task already closed is logged on it as it is: a time entry needs no pin, so the agent never reopens a task just to log, which would leave a reopen and a second close in its history.
- A closed task may complete its requirement or issue: the agent then offers to move it, as a choice among its allowed transitions. You decide; the agent never closes a requirement or an issue on its own. Every such question is an interactive choice, never a line of text to answer.
- A `◷ Pragma` button above the prompt opens a menu of the session's Pragma objects: the items the session created, moved, edited, commented, assigned, linked or logged time on, the requirements and issues its tasks answer, and their projects, with the minutes logged on each. An item only read (a candidate weighed while looking for the need) stays out. It is there from the session start in a registered directory, uncolored until the session touches a Pragma item. An entry opens its page. A task's minutes can be adjusted, a task deleted with its minutes moved to the previous one. The pinned task's unlogged minutes show at the end of the hint row under the prompt.
- The menu shows each item as the session last saw it. `/pragma:refresh` reads them again from Pragma: an item closed, reopened, renamed, archived or deleted elsewhere (the webapp, another session) shows as it is now, and so do the minutes of the session's time entries changed or deleted there. A pinned task closed or gone outside the session is unpinned, and its unlogged minutes go to the agent to log at its next turn.

Every refusal is a warning, not a lock: the same call repeated goes through. The person is in charge, not the rule.

### Setup

`/pragma:setup` walks through, once per machine and once per directory:

1. The Pragma MCP server (`https://api.pragma.pm/mcp`), registered under the name `pragma` in your user config, and signed in.
2. Who you are in Pragma: your actor id, stored in `~/.claude/pragma/identity.json`.
3. The directory: its organization and the default projects for work that belongs to no initiative — one catch-all project, one per kind of work (problems, improvements, kinds of your own), or none — stored in `~/.claude/pragma/directories.json`. The hooks cover the directory and everything under it, and are inert elsewhere.
4. Permission rules for the Pragma tools the agent calls on your behalf, so neither you nor the auto-mode classifier is asked for each.
5. Your preference for a step of a few minutes inside larger work: on the task it serves, or a task of its own. A quick fix on its own always gets its task.

### What the plugin reads and writes

Hooks and menu run inside Claude Code, as one module of its plugin runtime: no interpreter, no other dependency. They time the session from its own events, read your identity and the directory's registration under `~/.claude/pragma/`, and keep the session's state in the plugin's store. The only network calls are the agent's own calls to the Pragma MCP server, and the menu's, which go through the same tool path and the same permission check. Nothing is sent anywhere else, and nothing is written in the directory itself: the registration is per person because permissions are.

Requirements: Claude Code 2.1.311 or later.

### Layout

```
.claude-plugin/        plugin and marketplace manifests (the repository root is the plugin)
claude-code/hooks/     register.tsx (the module: the menu), tracking/ (the time-tracking hooks, protocol.ts what the agent is told), menu/
claude-code/skills/    /pragma:setup
claude-code/commands/  /pragma:refresh, served by the hooks
claude-code/types/     the plugin's state contract
```

Other harnesses get a folder each. The rules are the same everywhere; only the plumbing differs, and the shared part is extracted when the second harness arrives.

### Development

```
claude --plugin-dir /path/to/pragma-agent-plugins   # loads the plugin, hot-reloads the module on edit
claude plugin validate .                            # manifests, the module and what it hooks
claude plugin test .                                # the *.test.ts beside the code
tsc -p .                                            # once the engine has written .claude-plugin/types/
```

## License

[Unlicense](LICENSE): public domain.
