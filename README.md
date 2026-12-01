# dispatch-pro

**Simple prompts go to a fresh Haiku worker. Your main model never rereads the chat to answer them.**

A Claude Code mod. When a prompt is clearly simple (find this, run the tests, fix that typo in `README.md`), a new Haiku 5.5 agent that starts with an empty conversation does the job, and its reply is posted as the turn's answer. Anything else goes to whatever model you have selected, as usual.

```
> where is the dispatch-pro scorer? one line

● `score()` is defined at scripts/route.py:57.

  — claude-haiku-5-5 worker, which didn't read this chat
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

The worker has no memory of your chat. If a prompt only makes sense with it ("do that again"), the worker is told to hand it back, and your model answers. That costs one small Haiku request.

## Overrides

- `!big` at the start of a prompt keeps it on your selected model.
- `!quick` sends it to the worker. If the worker can't do it without the chat, it says so instead of passing it on.

**In the terminal, type a space first** (` !big …`). A `!` as the very first character switches Claude Code into bash mode, and your prompt runs as a shell command.

## What to expect

- The reply appears all at once when the worker finishes. It isn't streamed.
- The signature under the reply is how you know a worker wrote it. Your main model may later talk as if it wrote it.
- The worker has Read, Grep, Glob, Bash, Edit and Write, under your session's permission mode. It asks before doing what your main model would ask about.
- Esc stops the worker about a second later. A command it had already started may have had effects.
- If a worker fails partway, you're told and nothing is retried automatically, since it may have changed files.
- Haiku is a small model. Check answers that matter, or use `!big`.

## Settings

`~/.claude/dispatch-pro.json` or `.claude/dispatch-pro.json`:

```json
{ "enabled": true, "threshold": 2, "max_chars": 400, "show_user": true }
```

Raise `threshold` to delegate less, lower it to delegate more. `show_user: false` hides the status line and the signature. `enabled: false` stops automatic delegating; `!quick` still works. Changes apply from your next prompt.

## How it works

1. A `prompt.submit` hook runs `scripts/route.py` on each prompt you type.
2. For a simple one, a `turn.step` hook starts the worker with only that prompt and waits. Your model is not called.
3. An `agent.report` hook takes the worker's report, so it doesn't wake your model, and the mod posts it as the reply.

If scoring fails or a worker can't start, you get a short notice and your model answers.

## Tests

```bash
python3 -m unittest discover -v tests   # scoring, config, packaging
claude plugin test .                    # delegating
```

## License

MIT
