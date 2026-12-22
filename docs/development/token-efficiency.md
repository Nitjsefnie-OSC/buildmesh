# Token efficiency

Status: current

This contributor guide shows how to measure what Buildmesh spends on model
calls, and how to test the experiments that lower it. Use it before you change
a prompt, a tool result or a launch recipe that reaches a model.

Buildmesh assembles three kinds of request itself: Companion steps, Circuit
classifications and node names. It also adds text to requests that a harness
assembles: Circuit prompts, the Mesh Setup prompt and MCP tool definitions. The
harness owns everything else in an Agent Node's request, including its system
prompt, tools, cache breakpoints and compaction.

## Measure

| Question | Source |
|---|---|
| What do Agent Nodes use? | Observed Token Use ([providers.md](providers.md)) |
| Which part of a Claude Code session costs the most? | `node scripts/token-report.mjs` |
| What do Companion, naming and classification use? | `background_usage` lines in the app log |
| Does a Companion change keep tasks correct? | `node scripts/companion-eval.mjs` |

`token-report.mjs` reads local Claude Code transcripts and sends nothing. It
weights each token by billing type and divides the cost between sources by the
growth of each request. Shares by source are estimates; totals by billing type
are the recorded usage. A request copied into a forked session counts once. Tokens for the system prompt, tool definitions and skill lists appear
together as `static prefix`, because transcripts do not hold them separately.
The default weights fit the cost Claude Code reported for its default model in
December 2026. Pass `--weights` for another model.

A `background_usage` log line holds the purpose (`companion`, `naming` or
`classifier`), the model and five token counts. It holds no prompt text. A
launch whose final event has no usage writes no line.

`companion-eval.mjs` runs six short requests against a simulated fleet through
your Claude Code login, and the calls count against your account. One repetition
of one variant cost between $0.21 and $0.75 at the prices above. It reads the
tool catalog and the Relay brief from the Rust source, but the message layout is
a copy of `companion/dialogue.rs`: change both together. Each run carries a
random value, because a repeated prompt would hit the cache of the earlier run
and look cheaper than a real task.

## Experiments

Set `BUILDMESH_TOKEN_EXPERIMENTS` to a comma-separated list before you start
Buildmesh. All of them are off by default. To roll back, remove the name and
restart.

| Name | Effect |
|---|---|
| `isolated-background` | Runs Claude Code for Companion, naming and classification without the user's hooks or MCP servers |
| `companion-system-prompt` | Sends Companion's role and tool catalog as the system prompt instead of inside the first message, so later tasks reuse the cached copy and Claude Code's own system prompt is left out |
| `companion-compact-results` | Removes null fields, Mesh columns the model does not need (including the scratchpad) and repeated copies of a node's last message from Companion tool results |

## Companion results

Six tasks, four runs of each per variant, 22 December 2026, Claude Code 2.1.355
with its default model. The first three runs used a prototype of the script with a
shorter Relay brief. Every run passed its check.

| Variant | Passed | Cost per task | Steps | Change |
|---|---|---|---|---|
| One process per step (before) | 24/24 | $0.114 | 3.25 | |
| One process per task (now) | 24/24 | $0.057 | 3.75 | −50% |
| with `companion-system-prompt` | 24/24 | $0.040 | 3.63 | −65% |
| with both Companion experiments | 24/24 | $0.035 | 3.75 | −69% |

The checks are easy enough that every variant passes, so they show no large
regression and cannot show a small one. The extra steps in the new layout are
mostly a search for an existing issue before filing one.

## Promote an experiment

1. Run the Companion experiments through the eval with `--reps 5` or more, next
   to `live`. Require no lost task and a lower cost per task.
2. For `isolated-background`, compare classifier accuracy with
   [the classifier evaluation](classifier-eval.md), once with the variable set
   and once without, and confirm that naming still works with your login.
3. Use the experiment daily for a week and compare the `background_usage` lines.
4. Make it the default and delete its name from
   `src-tauri/src/token_experiments.rs`, or delete the code and record the null
   result here.

## Rejected

- **Not sending an open reviewer its own previous report again.** The reviewer
  node can hold a new session when its CLI restarted and could not resume, and
  then that report is the only copy of the findings. It needs a check of the
  session identity first.
- **One content block per history entry, in a new process per step.** No saving.
  Claude Code adds its environment message after the supplied blocks and puts
  the only cache breakpoint there.
- **An explicit `cache_control` on the last block.** It works only when its
  lifetime matches the one Claude Code chose for the login, and otherwise every
  request fails with a 400 error.
