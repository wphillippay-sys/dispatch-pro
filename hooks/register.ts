// dispatch-pro: a simple prompt is answered by a fresh Haiku worker that never
// reads your chat. Everything else goes to your selected model as usual.
//
// Your model is not called at all for a delegated prompt: the turn.step hook
// answers the turn with the worker's reply, so it lands in the chat like any
// other answer and your model can see it later.
import type { EngineInterface, Register } from 'claude-code'

const FROM_USER = new Set(['composer', 'bridge', 'sdk'])
const WORKER = 'dispatch-pro:quick'

// Registered from code: a hot reload doesn't pick up an agents/ folder.
const WORKER_SPEC = {
  name: 'quick',
  description: 'Answers simple prompts on Haiku. The dispatch-pro mod starts it.',
  model: 'haiku',
  effort: 'low',
  tools: ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'],
  maxTurns: 25,
  prompt: `You are a fast worker answering one small request typed by the user. Your final reply is shown to them as is.

You start with no conversation history. Before using any tool, decide whether the request makes sense on its own. Reply with exactly \`HANDBACK\` and nothing else if it points at an earlier conversation you can't see ("it", "that one", "again", "the other fix"), or needs real design decisions or a change across many files. A larger model with the history then takes it.

Otherwise:

- Check before you answer. Open the files or run the command that settles the question. A README, a file name or a search hit is only a lead: read the code it points to.
- "Where is X" is answered with the file and line where X is defined, not the places that mention it.
- Do exactly what was asked. Don't widen scope or "improve" nearby code.
- Lead with the answer and keep to the length asked for. Give file paths and line numbers where relevant, and say what failed. If you couldn't confirm something, say so in a few words. No preamble.`,
}

type Job = { prompt: string; isForced: boolean; show: boolean }
type Report = { status: string; text: string; warning: string | undefined }
type Worker = { model?: string; report?: Report }

// Runs the scorer. Any failure leaves the prompt on the selected model.
async function judge($: EngineInterface, prompt: string) {
  try {
    const run = await $.process.run(
      ['python3', '-B', `${$.plugin.root}/scripts/route.py`],
      { stdin: JSON.stringify({ prompt, cwd: await $.session.root() }), timeoutMs: 5000 },
    )
    if (run.exitCode !== 0) throw new Error(run.stderr.trim().split('\n').pop())
    const verdict: { quick: boolean; show: boolean } = JSON.parse(run.stdout)
    return verdict
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    $.ui.toast(`couldn't score that prompt, your model has it (${why})`)
    return undefined
  }
}

// Claude Code refuses tool calls for a moment after Esc, so stop the worker shortly after.
function stopSoon($: EngineInterface, id: string, triesLeft = 5) {
  $.clock.after(1000, async () => {
    const stopped = await $.tool.call({ tool: 'TaskStop', task_id: id })
    if (stopped.deny === undefined) return
    if (triesLeft > 1) stopSoon($, id, triesLeft - 1)
    else $.ui.toast("couldn't stop the Haiku worker, stop it from /tasks")
  })
}

// The reply to show for this job, or undefined to let the selected model answer.
async function delegate(
  $: EngineInterface,
  job: Job,
  workers: Map<string, Worker>,
  signal: AbortSignal,
) {
  const spawned = await $.agent.spawn({
    prompt: job.prompt, subagentType: WORKER, description: 'quick job',
  })
  if (spawned.agentId === undefined) {
    $.ui.toast(`couldn't start a Haiku worker, your model has it (${spawned.deny ?? 'no id'})`)
    return undefined
  }
  const id = spawned.agentId
  const worker: Worker = workers.get(id) ?? {}
  workers.set(id, worker)
  if (job.show) $.ui.status('Haiku worker on it')

  // Waiting in a `$` call doesn't count against the hook's time limit.
  while (worker.report === undefined) {
    // Esc ends the wait with a rejection. Letting it escape would skip this hook
    // and leave the worker running.
    await $.process.run(['python3', '-c', 'import time; time.sleep(0.3)']).catch(error => {
      if (!signal.aborted) throw error
    })
    if (signal.aborted) {
      stopSoon($, id)
      return ''
    }
  }
  workers.delete(id)

  const { status, text, warning } = worker.report
  const model = worker.model ?? spawned.model
  if (status === 'completed' && text.trim().replace(/[`.*]/g, '') === 'HANDBACK') {
    if (!job.isForced) {
      $.ui.toast('that one needs the chat, your model has it')
      return undefined
    }
    return "The Haiku worker can't do this without the chat. Resend it without !quick."
  }
  // No automatic retry after a failure: the worker may already have changed files.
  const body = status === 'completed'
    ? text
    : `The Haiku worker ${status} before finishing. Resend with !big to use your model.\n\n${text}`
  if (job.show) $.ui.status(`answered by ${model}`)
  return [warning, body, job.show ? `— ${model} worker, which didn't read this chat` : undefined]
    .filter(Boolean)
    .join('\n\n')
}

export const register: Register = on => {
  const waiting = new Map<string, Job>()    // judged simple, turn not started
  const jobs = new Map<string, Job>()       // by turn id
  const workers = new Map<string, Worker>() // by agent id
  let showIndicator = true

  on('session.start', async ($, e, next) => {
    await $.agent.register(WORKER_SPEC)
    return next(e)
  })

  // The mod starts the worker; the selected model has no use for it.
  on('agent.offer', { agent: 'dispatch-pro:quick' }, () => ({ isOffered: false }))

  on('prompt.submit', async ($, e, next) => {
    waiting.delete(e.text)
    const isTyped = FROM_USER.has(e.origin.kind) && e.command === undefined
    // The worker gets text only, so a prompt with images or files stays put.
    const isPlain = !e.attachments?.length
    const verdict = isTyped && isPlain ? await judge($, e.text) : undefined
    showIndicator = verdict?.show ?? showIndicator
    const isForced = /^\s*!quick/.test(e.text)
    const prompt = e.text.replace(/^\s*!quick\s*/, '')
    if (verdict?.quick && prompt.trim() !== '') {
      waiting.set(e.text, { prompt, isForced, show: verdict.show })
    }
    const result = await next(e)
    if (result.drop !== undefined) waiting.delete(e.text)
    return result
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      const job = waiting.get(e.text)
      waiting.delete(e.text)
      if (job) jobs.set(e.turnId, job)
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      const result = yield* next(e)
      const worker = workers.get(e.agentId)
      if (worker && result.usage) worker.model = result.usage.model
      return result
    }
    const job = e.index === 0 ? jobs.get(e.turnId) : undefined
    jobs.delete(e.turnId)
    if (job) {
      const answer = await delegate($, job, workers, next.signal)
      if (answer !== undefined) {
        yield { kind: 'text', index: 0, text: answer }
        return {
          turnId: e.turnId, index: e.index, answer,
          toolUses: [], stopReason: 'end_turn', usage: null,
        }
      }
    }
    if (showIndicator) $.ui.status(`${e.model} answering`)
    else $.ui.status(undefined)
    const result = yield* next(e)
    if (showIndicator && result.usage) $.ui.status(`answered by ${result.usage.model}`)
    return result
  })

  // The worker's report is ours to show: it must not wake the selected model.
  on('agent.report', async ($, e, next) => {
    const worker = workers.get(e.agentId)
    if (worker === undefined) return next(e)
    const reviewed = await next(e)  // keeps auto mode's review of the report
    worker.report = {
      status: e.status, text: reviewed.text ?? e.text, warning: reviewed.warning,
    }
    return { consumed: 'dispatch-pro shows this reply itself' }
  })
}
