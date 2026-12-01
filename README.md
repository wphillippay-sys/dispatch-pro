# dispatch-pro

**Simple prompts go to a fresh Haiku worker. Your main model never rereads the chat to answer them.**

A Claude Code mod. When a prompt is clearly simple (find this, run the tests, what does this file do), a new Haiku 5.5 agent that starts with an empty conversation does the job, and its reply is posted as the turn's answer. Anything else goes to whatever model you have selected, as usual.

```
> find the launch code word in notes.txt

● The launch code word is heliotrope, on line 1 of notes.txt.

  — claude-haiku-5-5 worker, which didn't read this chat

answered by claude-haiku-5-5 · est. saved $0.0079
```

## Install

Type this in a terminal Claude Code session, then confirm adding the marketplace and pick a scope:

```
/plugin install dispatch-pro --marketplace wphillippay-sys/dispatch-pro
```

Needs `python3` (3.9+), macOS or Linux, and a Claude Code version that runs mods. Built and tested on 2.1.333; the mod API is early access and may change.

If you use the [`dispatch`](https://github.com/wphillippay-sys/claude-code-mods) plugin, disable it, or your main model will also be told to delegate: `claude plugin disable dispatch@cc-mods`.

## Why not just switch models?

Each model has its own prompt cache. Switching a long chat to Haiku means Haiku reads the whole thing from scratch, which can cost far more than staying put. A fresh worker reads only its own instructions and your prompt.

Rough list-price figures from testing:

| | Cost |
| --- | --- |
| A small Haiku task, worker instructions already cached | about 0.07¢ |
| The same, nothing cached | about 0.15¢ |
| One Sonnet 5.5 request in a 265k-token chat, rereading it alone | about 2.7¢ |

A delegated prompt and its reply do join your chat, so your next main-model request pays for those few extra tokens.

### Turn off prompt suggestions to get the full saving

Claude Code's prompt suggestions (the dim "next prompt" guess) reread your chat on your main model after a turn, including a delegated one. To stop that, start Claude Code with:

```bash
CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION=false claude
```

## What gets delegated

The scoring rules come from `dispatch`. *Find, where is, run the tests, typo, rename, summarize* push toward Haiku. *Design, refactor, debug, why does, implement a feature, security, every/entire* push toward your model, and win ties. When in doubt, your model answers.

These always stay on your model:

- slash commands
- prompts of 400+ characters
- prompts with images or other attachments
- turns you didn't type: background task notifications, scheduled runs, other sessions, other plugins
- subagents, which keep their own model

### Prompts that need the chat

The worker has no memory of your chat, so a prompt that points back at it stays on your model, wherever in the prompt it does so: *again*, *like before*, *what we changed*, *the other one*, *that typo*, *fix it*, a bare *do this*. Ordinary wording such as *what does this file do*, *check that the tests pass* or *the file that defines the router* is still delegated.

This is pattern matching, so it can be wrong in both directions. If one slips through, the worker is told to hand it back and your model answers, at the cost of a small Haiku request. If one is held back that shouldn't be, use `quick:`.

## Overrides

- `big:` at the start of a prompt keeps it on your selected model.
- `quick:` sends it to the worker. If the worker can't do it, it says so instead of passing it on.

```
big: where is the config loaded?
quick: run the tests
```

## The worker is read-only

It has Read, Grep, Glob and Bash, and no editing tools. A hook checks each thing it tries to do:

| The worker tries | What happens |
| --- | --- |
| Reading, searching, a command Claude Code judges read-only (`ls`, `grep`, `git log`, …) | Your usual permission rules apply |
| Running tests | **You're asked**, even if your rules already allow the command |
| Anything else: writing, deleting, committing, pushing, installing, building | Refused, and the prompt is handed back |

A handed-back prompt goes to your model, with a short notice. If you used `quick:`, you're told to resend it without.

**Running tests.** These count as tests: `pytest`, `python -m pytest`, `python -m unittest`, `npm test` (also `pnpm`, `yarn`, and `test:name` scripts), `cargo test`, `go test`, `make test`, optionally after `cd dir &&` and trimmed with `| head` or `| tail`. Tests run your project's code, which can change files, so the dialog offers **Yes**, **Yes, and don't ask again**, or **No**. Your deny rules still win.

"Don't ask again" covers **only that exact command in that project**, in this and later sessions. Only trailing output trimming (`2>&1`, `| head`, `| tail`) is ignored. A different wording, such as `pytest -q` after `pytest`, is asked about again, and the worker may word the same request differently from one time to the next. Choices are saved in `~/.claude/dispatch-pro-tests.json`; delete a line to be asked again. An approved command still runs whatever the tests contain at the time, including after the code changes.

**What read-only rests on.** Claude Code's own judgment of which commands only read. It's a guard against a small model doing more than you asked, not a sandbox.

**Allowing edits.** Set `"worker_can_edit": true` and the worker also gets Edit and Write, and runs under your session's permission mode like any other agent, with no extra guard.

## Savings estimate

The status line shows a running total for the session, and `/savings` breaks it down. `/clear` starts a new total; resuming a session brings its total back.

```
Savings this session (an estimate, not a bill)

Answered by the worker: 1
  your model would have cost  ~$0.0086
  the worker cost              $0.0007
Handed back (a loss):   1, costing $0.0004
Failed or stopped:      0, costing $0.0000

Estimated net saving: $0.0075
```

- **The worker's cost** is its token counts, as the API reported them, at list price.
- **What your model would have cost** can't be observed for a job it didn't do, so it's predicted from measurements (below). It depends on how big your chat is, your model's price, and how much work the worker found: requests, new text read and text shown.
- **Handed back, failed and stopped** jobs saved nothing. Their whole cost is subtracted, and the total can go negative.

Prices are Anthropic's API list prices as of 2026-11-30, in `hooks/savings.ts`. On a subscription you aren't charged these dollars. Not counted: the few tokens a delegated prompt and reply add to your chat, prompt suggestions, and a cold cache (which would be paid on your model's next turn either way). A job on a model with no listed price is left out and noted.

### How accurate it is

On 2026-12-01 the same tasks were run by your model and by the worker, side by side: lookups, searches, summaries and test runs, in chats of about 50k and 165k tokens, at medium effort. 68 pairs were used, 37 on Sonnet 5.5 and 31 on Opus 5.5. Each of three figures your model's cost depends on (requests, new text, output) is a straight line in what the worker did, fitted to those pairs.

**It is deliberately low.** The fitted formula is right on average but was up to 55% high on some setups, so the result is scaled to 60%. Each prediction below was made without that task in the fit:

| Setup | Pairs | Real cost | Estimate |
| --- | --- | --- | --- |
| Sonnet 5.5, shorter chat | 16 | $0.336 | $0.198 (41% low) |
| Sonnet 5.5, longer chat | 15 | $0.649 | $0.366 (44% low) |
| Opus 5.5, shorter chat | 15 | $0.569 | $0.369 (35% low) |
| Opus 5.5, longer chat | 16 | $1.490 | $0.862 (42% low) |
| Sonnet 5.5, new tasks on files the chat had already read | 6 | $0.072 | $0.067 (7% low) |

- **Totals** came out 7% to 44% under the real cost in every setup.
- **A single job** was over the real cost 8 times in 68, by up to 129% before the scaling, so a single job can still read high.
- **Why 60%:** I picked it as the scale where no measured setup came out above the real cost. A new setup, model, or kind of task could still land above.

**Not covered:** edits, other effort levels, jobs much bigger than these, and other models, which get a line halfway between the two. Handbacks and failures are still counted at their full cost, so the total is lower on both sides.

## What to expect

- The reply appears all at once when the worker finishes. It isn't streamed.
- The signature under the reply is how you know a worker wrote it. Your main model may later talk as if it wrote it.
- Esc stops the worker about a second later. A command it had already started may have had effects.
- If a worker fails partway, you're told and nothing is retried automatically.
- Haiku is a small model. Check answers that matter, or use `big:`.

## Settings

`~/.claude/dispatch-pro.json` or `.claude/dispatch-pro.json` (the project's wins):

```json
{ "enabled": true, "threshold": 2, "max_chars": 400, "show_user": true, "worker_can_edit": false }
```

Raise `threshold` to delegate less, lower it to delegate more. `show_user: false` hides the status line and the signature; `/savings` still works. `enabled: false` stops automatic delegating; `quick:` still works. A project's file can set `worker_can_edit`, so look before working in a repository you don't trust. Changes apply from your next prompt.

## How it works

1. A `prompt.submit` hook runs `scripts/route.py` on each prompt you type.
2. For a simple one, a `turn.step` hook starts the worker with only that prompt and waits. Your model is not called.
3. A `tool.check` hook holds the worker to reading, and asks you before it runs tests.
4. An `agent.report` hook takes the worker's report, so it doesn't wake your model, and the mod posts it as the reply and updates the estimate.

If scoring fails or a worker can't start, you get a short notice and your model answers.

## Tests

```bash
python3 -m unittest discover -v tests   # scoring, chat check, config, packaging
claude plugin test .                    # delegating, read-only guard, estimate
```

## License

MIT
