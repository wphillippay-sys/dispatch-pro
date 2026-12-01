// dispatch-pro: a simple prompt is answered by a fresh Haiku worker that never
// reads your chat. Everything else goes to your selected model as usual.
//
// Your model is not called at all for a delegated prompt: the turn.step hook
// answers the turn with the worker's reply, so it lands in the chat like any
// other answer and your model can see it later.
//
// The worker is read-only unless the config says otherwise: the tool.check hook
// refuses anything Claude Code doesn't judge read-only, except running tests,
// which it asks the user about.
import type { EngineInterface, Register } from 'claude-code'

import { addJob, breakdown, EMPTY, total, type Ledger, type Main, type Step } from './savings'
import { testCommand } from './shell'

const FROM_USER = new Set(['composer', 'bridge', 'sdk'])
const WORKER = 'dispatch-pro:quick'          // read-only
const EDITOR = 'dispatch-pro:quick-edit'     // with "worker_can_edit": true
const FORCE = /^\s*(!quick|[Qq][Uu][Ii][Cc][Kk]:)\s*/
const WRITERS = new Set(['Edit', 'Write', 'NotebookEdit'])
const REFUSED =
  'dispatch-pro: this worker is read-only, so that was refused. ' +
  'Reply with exactly HANDBACK and nothing else.'

// Registered from code: a hot reload doesn't pick up an agents/ folder.
const INSTRUCTIONS = `You are a fast worker answering one small request typed by the user. Your final reply is shown to them as is.

You start with no conversation history. Before using any tool, decide whether the request makes sense on its own. Reply with exactly \`HANDBACK\` and nothing else if it points at an earlier conversation you can't see ("it", "that one", "again", "the other fix"), or needs real design decisions or a change across many files. A larger model with the history then takes it.

Otherwise:

- Check before you answer. Open the files or run the command that settles the question. A README, a file name or a search hit is only a lead: read the code it points to.
- "Where is X" is answered with the file and line where X is defined, not the places that mention it.
- Do exactly what was asked. Don't widen scope or "improve" nearby code.
- Lead with the answer and keep to the length asked for. Give file paths and line numbers where relevant, and say what failed. If you couldn't confirm something, say so in a few words. No preamble.`

const READ_ONLY = `

You are read-only. If the request needs you to create, change or delete a file, commit, push or install anything, reply with exactly \`HANDBACK\` and nothing else, before doing anything. Use Bash only for read-only commands, and to run tests with one plain command such as \`pytest\`, \`python3 -m unittest\`, \`npm test\`, \`cargo test\`, \`go test ./...\` or \`make test\`; the user is asked before a test runs. You are already in the project folder, so use relative paths and add no options beyond -q or -v. Anything else is refused.`

const SPEC = {
  description: 'Answers simple prompts on Haiku. The dispatch-pro mod starts it.',
  model: 'haiku',
  effort: 'low',
  maxTurns: 25,
}
const WORKER_SPEC = {
  ...SPEC,
  name: 'quick',
  tools: ['Read', 'Grep', 'Glob', 'Bash'],
  prompt: INSTRUCTIONS + READ_ONLY,
}
const EDITOR_SPEC = {
  ...SPEC,
  name: 'quick-edit',
  tools: ['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write'],
  prompt: INSTRUCTIONS,
}

// `forced` is the override the person typed, if they typed one.
type Job = { prompt: string; forced: string | undefined; show: boolean; canEdit: boolean }
type Report = { status: string; text: string; warning: string | undefined; isHandback: boolean }
type Worker = {
  baseline: Main
  steps: Step[]
  show: boolean
  wasRefused?: true   // tried something a read-only worker may not do
  wasStopped?: true
  report?: Report
  inFlight: number     // requests that haven't reported their cost yet
  isClaimed?: true     // being counted
  isCounted?: true     // in the total
}
type Session = {
  workers: Map<string, Worker>          // running, by agent id
  readOnly: Map<string, boolean>        // by agent id: is it a read-only worker
  ledger: Ledger
  ledgerOf?: string                     // the session id the ledger belongs to
  hasEditor: boolean
}

// Runs the scorer. Any failure leaves the prompt on the selected model.
async function judge($: EngineInterface, prompt: string) {
  try {
    const run = await $.process.run(
      ['python3', '-B', `${$.plugin.root}/scripts/route.py`],
      { stdin: JSON.stringify({ prompt, cwd: await $.session.root() }), timeoutMs: 5000 },
    )
    if (run.exitCode !== 0) throw new Error(run.stderr.trim().split('\n').pop())
    const verdict: { quick: boolean; show: boolean; edit?: boolean } = JSON.parse(run.stdout)
    return verdict
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    $.ui.toast(`couldn't score that prompt, your model has it (${why})`)
    return undefined
  }
}

// The running total is kept per session, so a resumed session goes on counting.
// /clear and /resume change the session without starting the mod again.
async function loadLedger($: EngineInterface, session: Session) {
  try {
    const id = await $.session.id()
    if (id === session.ledgerOf) return
    const saved = await $.store.get(`savings:${id}`)
    session.ledger = { ...EMPTY, ...(saved as Partial<Ledger> | undefined) }
    session.ledgerOf = id
  } catch {
    // the total stays as it is
  }
}

// Adds a finished job to the total, once.
async function tally($: EngineInterface, session: Session, worker: Worker) {
  const { report } = worker
  if (report === undefined || worker.isClaimed) return
  worker.isClaimed = true
  const outcome = worker.wasStopped || report.status !== 'completed' ? 'lost'
    : report.isHandback ? 'handedBack' : 'answered'
  await loadLedger($, session)
  session.ledger = addJob(session.ledger, outcome, worker.steps, worker.baseline)
  worker.isCounted = true
  if (worker.wasStopped && worker.show) status($, session, 'Haiku worker stopped')
  try {
    await $.store.set(`savings:${await $.session.id()}`, session.ledger)
  } catch {
    // the total still shows; it just won't survive a restart
  }
}

// The size of the chat your model would have reread.
async function chatTokens($: EngineInterface) {
  try {
    const { tokens } = (await $.session.usage()).context
    if (tokens !== undefined) return tokens
    // No response yet (a new or just-compacted chat): Claude Code's local count.
    const { context } = await $.session.usage({ breakdown: 'summary' })
    return context.breakdown?.totalTokens ?? 0
  } catch {
    return 0
  }
}

function status($: EngineInterface, session: Session, text: string) {
  const saved = total(session.ledger)
  $.ui.status(saved === undefined ? text : `${text} · ${saved}`)
}

// Also answers for workers this copy of the module didn't start (after a reload).
async function isReadOnly($: EngineInterface, session: Session, agentId: string) {
  const known = session.readOnly.get(agentId)
  if (known !== undefined) return known
  const agent = (await $.agent.list()).find(one => one.id === agentId)
  if (agent !== undefined) session.readOnly.set(agentId, agent.type === WORKER)
  return agent?.type === WORKER
}

// Tests run the project's code, so each run is asked about, unless the person
// chose never to be asked about that exact command in this project again.
async function approveTest($: EngineInterface, command: string) {
  const YES = 'Yes'
  const ALWAYS = "Yes, and don't ask again"
  try {
    const file = `${await $.env.get('HOME')}/.claude/dispatch-pro-tests.json`
    const root = await $.session.root()
    const saved: Record<string, string[]> = (await $.fs.exists(file))
      ? JSON.parse(String(await $.fs.read(file)))
      : {}
    if (saved[root]?.includes(command)) return { decision: 'allow' as const }
    const answer = await $.ui.ask(
      `dispatch-pro: let the Haiku worker run this project's tests with \`${command}\`? ` +
        `Tests run project code, which can change files. "Don't ask again" covers only ` +
        'this exact command in this project. Run it?',
      { header: 'Run tests', options: [YES, ALWAYS, 'No'] },
    )
    if (answer === ALWAYS) {
      const commands = [...(saved[root] ?? []), command]
      await $.fs.write(file, `${JSON.stringify({ ...saved, [root]: commands }, null, 2)}\n`)
        .catch(() => $.ui.toast(`couldn't save that to ${file}, you'll be asked again`))
    }
    if (answer === YES || answer === ALWAYS) return { decision: 'allow' as const }
  } catch {
    // dismissed, nobody to ask, or an unreadable list: not approved
  }
  return { decision: 'deny' as const, reason: 'dispatch-pro: running that test command was not approved.' }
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

// Counts a job when its report is in and every request has reported its cost.
// In auto mode the worker sends its report from inside its last request, so
// whichever of the two comes second does the counting.
async function settle($: EngineInterface, session: Session, worker: Worker) {
  if (worker.inFlight === 0) await tally($, session, worker)
}

// The reply to show for this job, or undefined to let the selected model answer.
async function delegate(
  $: EngineInterface,
  job: Job,
  mainModel: string,
  session: Session,
  signal: AbortSignal,
) {
  if (job.canEdit && !session.hasEditor) {
    await $.agent.register(EDITOR_SPEC)
    session.hasEditor = true
  }
  // Read before the worker starts: the chat as your model would have reread it.
  const baseline = { model: mainModel, chatTokens: await chatTokens($) }
  const spawned = await $.agent.spawn({
    prompt: job.prompt,
    subagentType: job.canEdit ? EDITOR : WORKER,
    description: 'quick job',
  })
  if (spawned.agentId === undefined) {
    $.ui.toast(`couldn't start a Haiku worker, your model has it (${spawned.deny ?? 'no id'})`)
    return undefined
  }
  const id = spawned.agentId
  const worker: Worker = { baseline, steps: [], show: job.show, inFlight: 0 }
  session.readOnly.set(id, !job.canEdit)
  session.workers.set(id, worker)
  if (job.show) status($, session, 'Haiku worker on it')

  // Waiting in a `$` call doesn't count against the hook's time limit. After the
  // report, the last request gets a few seconds to say what it cost.
  let overtime = 20
  while (worker.report === undefined || (!worker.isCounted && overtime-- > 0)) {
    // Esc ends the wait with a rejection. Letting it escape would skip this hook
    // and leave the worker running.
    await $.process.run(['python3', '-c', 'import time; time.sleep(0.3)']).catch(error => {
      if (!signal.aborted) throw error
    })
    if (signal.aborted) {
      worker.wasStopped = true
      stopSoon($, id)
      return ''
    }
  }
  await tally($, session, worker)   // does nothing if already counted
  session.workers.delete(id)

  const { status: ended, text, warning, isHandback } = worker.report
  const model = worker.steps.at(-1)?.model ?? spawned.model
  if (ended === 'completed' && isHandback) {
    if (job.forced === undefined) {
      $.ui.toast('that one needs the chat or an edit, your model has it')
      return undefined
    }
    const why = job.canEdit ? 'it needs the chat' : "it needs the chat, or an edit and edits are off"
    if (job.show) status($, session, `handed back by ${model}`)
    return `The Haiku worker can't do this one: ${why}. Resend it without ${job.forced}.`
  }
  // No automatic retry after a failure: the worker may already have changed files.
  const body = ended === 'completed'
    ? text
    : `The Haiku worker ${ended} before finishing. Resend with big: to use your model.\n\n${text}`
  if (job.show) status($, session, `answered by ${model}`)
  return [warning, body, job.show ? `— ${model} worker, which didn't read this chat` : undefined]
    .filter(Boolean)
    .join('\n\n')
}

export const register: Register = on => {
  const waiting = new Map<string, Job>()    // judged simple, turn not started
  const jobs = new Map<string, Job>()       // by turn id
  const session: Session = {
    workers: new Map(), readOnly: new Map(), ledger: EMPTY, hasEditor: false,
  }
  let showIndicator = true

  on('session.start', async ($, e, next) => {
    await $.agent.register(WORKER_SPEC)
    await $.command.register({
      name: 'savings',
      description: "dispatch-pro's estimate of what delegating has saved this session",
    })
    await loadLedger($, session)
    return next(e)
  })

  on('command.run', { command: 'savings' }, async $ => {
    await loadLedger($, session)
    return { text: breakdown(session.ledger) }
  })

  // The mod starts the workers; the selected model has no use for them.
  on('agent.offer', { agent: 'dispatch-pro:quick' }, () => ({ isOffered: false }))
  on('agent.offer', { agent: 'dispatch-pro:quick-edit' }, () => ({ isOffered: false }))

  // Holds a read-only worker to reading, whatever the person's allow rules say.
  on('tool.check', async ($, e, next) => {
    const { agentId } = e
    if (agentId === undefined || !(await isReadOnly($, session, agentId))) return next(e)
    const isShell = e.tool === 'Bash'
    if (!WRITERS.has(e.tool) && (!isShell || e.isReadOnly)) return next(e)
    const command = isShell ? testCommand(String((e.input as { command?: unknown }).command)) : undefined
    if (command === undefined) {
      const worker = session.workers.get(agentId)
      if (worker) worker.wasRefused = true
      return { decision: 'deny', reason: REFUSED }
    }
    const verdict = await next(e)
    if (verdict.decision === 'deny') return verdict   // the person's own rules still apply
    return approveTest($, command)
  }).catch((_, e, next) =>
    // A broken guard must not let a read-only worker write.
    e.agentId !== undefined && session.readOnly.get(e.agentId)
      ? { decision: 'deny', reason: REFUSED }
      : next(e),
  )

  on('prompt.submit', async ($, e, next) => {
    waiting.delete(e.text)
    const isTyped = FROM_USER.has(e.origin.kind) && e.command === undefined
    // The worker gets text only, so a prompt with images or files stays put.
    const isPlain = !e.attachments?.length
    const verdict = isTyped && isPlain ? await judge($, e.text) : undefined
    showIndicator = verdict?.show ?? showIndicator
    const forced = e.text.match(FORCE)?.[1]?.toLowerCase()
    const prompt = e.text.replace(FORCE, '')
    if (verdict?.quick && prompt.trim() !== '') {
      waiting.set(e.text, { prompt, forced, show: verdict.show, canEdit: verdict.edit === true })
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
      const worker = session.workers.get(e.agentId)
      if (worker) worker.inFlight++
      try {
        const result = yield* next(e)
        const calls = result.toolUses.map(use => use.name + JSON.stringify(use.input))
        const shownChars = result.answer.length + calls.join('').length
        if (result.usage) worker?.steps.push({ ...result.usage, shownChars })
        return result
      } finally {
        if (worker) {
          worker.inFlight--
          await settle($, session, worker)
        }
      }
    }
    const job = e.index === 0 ? jobs.get(e.turnId) : undefined
    jobs.delete(e.turnId)
    if (e.index === 0) await loadLedger($, session)
    if (job) {
      const answer = await delegate($, job, e.model, session, next.signal)
      if (answer !== undefined) {
        yield { kind: 'text', index: 0, text: answer }
        return {
          turnId: e.turnId, index: e.index, answer,
          toolUses: [], stopReason: 'end_turn', usage: null,
        }
      }
    }
    if (showIndicator) status($, session, `${e.model} answering`)
    else $.ui.status(undefined)
    const result = yield* next(e)
    if (showIndicator && result.usage) status($, session, `answered by ${result.usage.model}`)
    return result
  })

  // The worker's report is ours to show: it must not wake the selected model.
  on('agent.report', async ($, e, next) => {
    const worker = session.workers.get(e.agentId)
    if (worker === undefined) return next(e)
    const reviewed = await next(e)  // keeps auto mode's review of the report
    const text = reviewed.text ?? e.text
    worker.report = {
      status: e.status,
      text,
      warning: reviewed.warning,
      isHandback: worker.wasRefused === true || text.trim().replace(/[`.*]/g, '') === 'HANDBACK',
    }
    await settle($, session, worker)
    if (worker.wasStopped) session.workers.delete(e.agentId)
    return { consumed: 'dispatch-pro shows this reply itself' }
  })
}
