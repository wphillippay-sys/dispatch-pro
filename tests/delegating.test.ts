// The mod's delegating, run with: claude plugin test .
// The engine, the scorer and the worker are faked (a mod test starts no
// processes); the real scorer is covered by tests/test_route.py.

import type { On, PromptSubmitInput } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const MAIN = 'claude-opus-5-5'
const FOOTER = "— claude-haiku-5-5 worker, which didn't read this chat"

type Script = {
  status?: 'completed' | 'failed' | 'stopped'
  reply?: string
  warning?: string
  deny?: string
  scorerError?: string
  canEdit?: boolean
  tries?: { tool: string; command?: string; isReadOnly?: true }[] // by the worker
  rule?: 'allow' | 'ask' | 'deny' // the person's own permission rules
  answer?: string // their pick in the test dialog; none: dismissed
  chatTokens?: number
  countedTokens?: number // the local count, when no response has arrived yet
  usage?: { input: number; write: number; output: number }
  wrote?: string // the text each worker request showed
  files?: Record<string, string>
  isReadOnlyHome?: true
  sessionId?: string // change it to stand for /clear or /resume
  isReportedMidStep?: true // auto mode: the report goes out inside the last request
}

// A prompt containing "simple" (or starting "!quick") is judged simple; one
// containing "quiet" hides the indicator. The worker reports while the mod waits.
function world($: Engine, on: On, script: Script = {}) {
  const seen = {
    main: [] as (string | undefined)[], // turn ids that reached the selected model
    spawned: [] as string[],
    scored: [] as string[],
    status: [] as (string | undefined)[],
    toasts: [] as string[],
    consumed: [] as boolean[],
    types: [] as string[], // agent type of each spawn
    verdicts: [] as string[], // what the worker's tool calls were told
    asked: [] as string[],
    files: { ...script.files } as Record<string, string>,
  }
  let running: string | undefined
  let midStep: (() => Promise<void>) | undefined

  mock.clock(on)
  on('process.run', async (_, e) => {
    let stdout = ''
    let stderr = ''
    if (e.init?.stdin !== undefined) {
      const { prompt } = JSON.parse(e.init.stdin)
      seen.scored.push(prompt)
      const quick = prompt.includes('simple') || prompt.trim().startsWith('!quick')
      const edit = script.canEdit ? { edit: true } : {}
      stdout = JSON.stringify({ quick, show: !prompt.includes('quiet'), ...edit })
      stderr = script.scorerError ?? ''
    } else if (running !== undefined) {
      const agentId = running
      running = undefined
      // The worker's own request, which tells the mod which model ran it.
      if (!script.isReportedMidStep) await step($, 'worker-turn', 0, agentId)
      for (const { tool, command, isReadOnly } of script.tries ?? []) {
        const verdict = await $.tool.check({
          tool, input: { command }, agentId, ...(isReadOnly && { isReadOnly }),
        })
        seen.verdicts.push(verdict.decision)
      }
      const report = async () => {
        const result = await $.agent.report({
          agentId,
          subagentType: 'dispatch-pro:quick',
          provider: { kind: 'plugin', name: 'dispatch-pro' } as never,
          status: script.status ?? 'completed',
          text: script.reply ?? 'found it',
        })
        seen.consumed.push(result.consumed !== undefined)
      }
      if (script.isReportedMidStep) {
        midStep = report
        await step($, 'worker-turn', 0, agentId)
      } else await report()
    }
    return {
      value: {
        stdout,
        stderr,
        exitCode: stderr ? 1 : 0,
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })
  on('agent.spawn', (_, e) => {
    if (script.deny) return { deny: script.deny }
    seen.spawned.push(e.prompt)
    // The kit hands a plugin's spawn over in the Agent tool's own spelling.
    seen.types.push(e.subagentType ?? (e as { subagent_type?: string }).subagent_type ?? '')
    running = `w${seen.spawned.length}`
    const started = { model: 'claude-haiku-5-5', agentId: running }
    // The kit takes a started agent's id from `result`.
    return { ...started, result: started } as never
  })
  on('agent.report', (_, e) => ({ text: e.text, warning: script.warning }))
  on('session.root', () => ({ value: '/project' }))
  on('ui.status', (_, e) => {
    seen.status.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', (_, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('agent.list', () => ({ value: [] }))
  on('agent.register', (_, e) => ({ value: { agent: `dispatch-pro:${e.name}` } as never }))
  on('tool.check', (_, e) => ({
    decision: e.tool === 'AskUserQuestion' ? 'allow' : (script.rule ?? 'ask'),
  }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const [first] = e.questions
    seen.asked.push(first!.question)
    if (script.answer === undefined) return { deny: 'dismissed' }
    return { result: { questions: e.questions, answers: { [first!.question]: script.answer } } }
  })
  on('session.id', () => ({ value: script.sessionId ?? 'session-1' }))
  on('session.usage', (_, e) => {
    const { breakdown } = e as { breakdown?: string }
    const counted = breakdown && { totalTokens: script.countedTokens ?? 0 }
    return {
      value: {
        startedAt: 0, rateLimits: [],
        context: { window: 1_000_000, tokens: script.chatTokens, breakdown: counted as never },
      },
    }
  })
  mock.store(on)
  mock.env(on, { HOME: '/home' })
  on('fs.exists', (_, e) => ({ value: e.path in seen.files }))
  on('fs.read', (_, e) => ({ value: seen.files[e.path]! }))
  on('fs.write', (_, e) => {
    if (script.isReadOnlyHome) throw new Error('read-only file system')
    seen.files[e.path] = e.text
    return { value: undefined }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    if (e.agentId === undefined) seen.main.push(e.turnId)
    else await midStep?.()
    return {
      turnId: e.turnId,
      index: e.index,
      answer: e.agentId ? (script.wrote ?? '') : 'from the selected model',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: e.agentId?.startsWith('w')
        ? {
            model: 'claude-haiku-5-5',
            input_tokens: script.usage?.input ?? 1,
            output_tokens: script.usage?.output ?? 1,
            cache_creation_input_tokens: script.usage?.write ?? 0,
            cache_read_input_tokens: 0,
          }
        : null,
    }
  })

  return seen
}

function submit($: Engine, text: string, extra: Partial<PromptSubmitInput> = {}) {
  return $.prompt.submit({
    text,
    origin: { kind: 'composer' },
    wait: false,
    ...extra,
  })
}

async function step($: Engine, turnId: string, index = 0, agentId?: string) {
  const stream = $.turn.step({
    turnId,
    index,
    model: MAIN,
    messageCount: 1,
    ...(agentId && { agentId }),
  })
  let shown = ''
  for await (const chunk of stream) {
    if (chunk.kind === 'text') shown += chunk.text
  }
  return shown
}

async function turn($: Engine, turnId: string, text: string) {
  await submit($, text)
  await $.turn.start({ turnId, text })
  return step($, turnId)
}

test('a worker answers a simple prompt; the selected model is not called', async ($, on) => {
  const seen = world($, on)

  const shown = await turn($, 't1', 'a simple lookup')

  expect(seen.spawned).toEqual(['a simple lookup'])
  expect(shown).toBe(`found it\n\n${FOOTER}`)
  expect(seen.main).toEqual([])
  expect(seen.consumed).toEqual([true])
})

test('a hard prompt stays on the selected model', async ($, on) => {
  const seen = world($, on)

  await turn($, 't1', 'a simple lookup')
  await turn($, 't2', 'a hard design question')

  expect(seen.spawned).toEqual(['a simple lookup'])
  expect(seen.main).toEqual(['t2'])
})

test('only the first request of a turn is delegated', async ($, on) => {
  const seen = world($, on)

  await turn($, 't1', 'a simple lookup')
  await step($, 't1', 1)

  expect(seen.spawned.length).toBe(1)
  expect(seen.main).toEqual(['t1'])
})

test('a worker that needs the chat hands the prompt back', async ($, on) => {
  const seen = world($, on, { reply: '`HANDBACK`' })

  await turn($, 't1', 'a simple lookup')

  expect(seen.main).toEqual(['t1'])
  expect(seen.toasts[0]).toContain('needs the chat')
})

test('!quick is stripped, and a handback does not move it', async ($, on) => {
  const seen = world($, on, { reply: 'HANDBACK' })

  const shown = await turn($, 't1', ' !quick do that again')

  expect(seen.spawned).toEqual(['do that again'])
  expect(shown).toContain('without !quick')
  expect(seen.main).toEqual([])
})

test('a failed worker is reported, not retried', async ($, on) => {
  const seen = world($, on, { status: 'failed', reply: 'half done' })

  const shown = await turn($, 't1', 'a simple edit')

  expect(shown).toContain('failed before finishing')
  expect(shown).toContain('half done')
  expect(seen.main).toEqual([])
})

test("auto mode's warning on a report is shown above it", async ($, on) => {
  world($, on, { warning: 'SECURITY WARNING' })

  const shown = await turn($, 't1', 'a simple lookup')

  expect(shown.startsWith('SECURITY WARNING\n\nfound it')).toBe(true)
})

test('if no worker can start, the selected model answers', async ($, on) => {
  const seen = world($, on, { deny: 'at the agent limit' })

  await turn($, 't1', 'a simple lookup')

  expect(seen.main).toEqual(['t1'])
  expect(seen.toasts[0]).toContain('at the agent limit')
})

test('if the scorer fails, the selected model answers', async ($, on) => {
  const seen = world($, on, { scorerError: 'ValueError: bad config' })

  await turn($, 't1', 'a simple lookup')

  expect(seen.spawned).toEqual([])
  expect(seen.main).toEqual(['t1'])
  expect(seen.toasts[0]).toContain('bad config')
})

test('slash commands, images and untyped prompts are not scored', async ($, on) => {
  const seen = world($, on)

  const skipped: Partial<PromptSubmitInput>[] = [
    { command: { name: 'simple', args: '' } },
    { attachments: [{ type: 'image' } as never] },
    { origin: { kind: 'task-notification' } as never },
    { origin: { kind: 'plugin' } as never },
  ]
  for (const [i, extra] of skipped.entries()) {
    await submit($, `simple ${i}`, extra)
    await $.turn.start({ turnId: `t${i}`, text: `simple ${i}` })
    await step($, `t${i}`)
  }

  expect(seen.scored).toEqual([])
  expect(seen.spawned).toEqual([])
  expect(seen.main).toEqual(['t0', 't1', 't2', 't3'])
})

test("other agents' requests and reports pass through", async ($, on) => {
  const seen = world($, on)

  await submit($, 'a simple lookup')
  await $.turn.start({ turnId: 't1', text: 'a simple lookup' })
  await step($, 't1', 0, 'someone-else')
  const report = await $.agent.report({
    agentId: 'someone-else',
    subagentType: 'Explore',
    provider: { kind: 'builtin' } as never,
    status: 'completed',
    text: 'their report',
  })

  expect(seen.spawned).toEqual([])
  expect(report.text).toBe('their report')
})

test('the indicator can be turned off', async ($, on) => {
  const seen = world($, on)

  const shown = await turn($, 't1', 'a simple quiet lookup')

  expect(shown).toBe('found it')
  expect(seen.status).toEqual([])
})

test('the indicator names who answered', async ($, on) => {
  const seen = world($, on)

  await turn($, 't1', 'a simple lookup')

  expect(seen.status).toEqual([
    'Haiku worker on it',
    'answered by claude-haiku-5-5',
  ])
})

test('the worker is registered on Haiku and hidden from the model', async ($, on) => {
  const specs: { name: string; model?: string }[] = []
  on('agent.register', (_, e) => {
    specs.push(e)
    return { value: { agent: 'dispatch-pro:quick' } as never }
  })
  on('session.start', () => ({ cwd: '/project' }))
  on('agent.offer', () => ({ isOffered: true }))

  await $.session.start({} as never)
  const offer = await $.agent.offer({
    agent: 'dispatch-pro:quick',
    description: '',
    source: 'plugin',
    provider: { kind: 'plugin', name: 'dispatch-pro' } as never,
  })

  expect(specs.map(s => [s.name, s.model])).toEqual([['quick', 'haiku']])
  expect(offer.isOffered).toBe(false)
})

// --- overrides ---------------------------------------------------------------

test('quick: and Quick: are stripped before the worker sees the prompt', async ($, on) => {
  const seen = world($, on)
  // The faked scorer only knows "simple" and "!quick", so say both.
  await turn($, 't1', 'quick: a simple lookup')
  await turn($, 't2', '  Quick:a simple rename')

  expect(seen.spawned).toEqual(['a simple lookup', 'a simple rename'])
})

test('a forced handback names the override that was typed', async ($, on) => {
  const seen = world($, on, { reply: 'HANDBACK' })

  const shown = await turn($, 't1', 'quick: a simple edit')

  expect(shown).toContain('Resend it without quick:.')
  expect(seen.main).toEqual([])
})

// --- the read-only worker ----------------------------------------------------

test('by default the worker gets no editing tools', async ($, on) => {
  const specs: { name: string; tools?: readonly string[] }[] = []
  on('agent.register', (_, e) => {
    specs.push(e)
    return { value: { agent: 'dispatch-pro:quick' } as never }
  })
  on('session.start', () => ({ cwd: '/project' }))

  await $.session.start({} as never)

  expect(specs.map(s => s.tools)).toEqual([['Read', 'Grep', 'Glob', 'Bash']])
})

test('an edit request is refused and handed back to the selected model', async ($, on) => {
  const seen = world($, on, {
    reply: 'done!', // even if the worker claims otherwise
    tries: [{ tool: 'Bash', command: 'echo hi > notes.txt' }],
    rule: 'allow', // an allow rule of the person's doesn't lift it
  })

  await turn($, 't1', 'a simple edit')

  expect(seen.types).toEqual(['dispatch-pro:quick'])
  expect(seen.verdicts).toEqual(['deny'])
  expect(seen.asked).toEqual([])
  expect(seen.main).toEqual(['t1'])
})

test('writes, deletes, commits, pushes and installs are all refused', async ($, on) => {
  const commands = [
    'rm notes.txt', 'git commit -am x', 'git push', 'npm install', 'pip install x',
    'sed -i s/a/b/ f', 'python3 -c "open(1)"', 'pytest && git push',
    'pytest; rm -rf .', 'pytest > out.txt', 'npm test | tee log', 'make test deploy',
    'pytest $(rm x)', 'npm run build',
  ]
  const seen = world($, on, {
    tries: [
      ...commands.map(command => ({ tool: 'Bash', command })),
      { tool: 'Edit' },
      { tool: 'Write' },
    ],
    answer: 'Yes',
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(Array(commands.length + 2).fill('deny'))
  expect(seen.asked).toEqual([])
})

test('read-only commands follow the usual rules, and the reply is shown', async ($, on) => {
  const seen = world($, on, {
    tries: [{ tool: 'Bash', command: 'git log', isReadOnly: true }, { tool: 'Read' }],
    rule: 'allow',
  })

  const shown = await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['allow', 'allow'])
  expect(shown).toContain('found it')
  expect(seen.main).toEqual([])
})

test('a test run is asked about, even if the rules would allow it', async ($, on) => {
  const seen = world($, on, {
    tries: [{ tool: 'Bash', command: 'cd /project && python3 -m unittest -v 2>&1 | tail -20' }],
    rule: 'allow',
    answer: 'Yes',
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['allow'])
  expect(seen.asked[0]).toContain('cd /project && python3 -m unittest -v')
  expect(seen.files).toEqual({})
  expect(seen.main).toEqual([])
})

test('saying no, or dismissing, stops the test without a handback', async ($, on) => {
  const seen = world($, on, { tries: [{ tool: 'Bash', command: 'npm test' }], answer: 'No' })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['deny'])
  expect(seen.main).toEqual([])
})

test("\"don't ask again\" is remembered for that exact command in that project", async ($, on) => {
  const file = '/home/.claude/dispatch-pro-tests.json'
  const seen = world($, on, {
    tries: [{ tool: 'Bash', command: 'pytest -q' }, { tool: 'Bash', command: 'pytest -q' },
      { tool: 'Bash', command: 'pytest -x' }],
    answer: "Yes, and don't ask again",
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['allow', 'allow', 'allow'])
  expect(seen.asked.length).toBe(2) // once per distinct command
  expect(seen.asked[0]).toContain('only this exact command')
  expect(JSON.parse(seen.files[file]!)).toEqual({ '/project': ['pytest -q', 'pytest -x'] })
})

test('one approval does not reach other commands or other projects', async ($, on) => {
  const commands = ['pytest -q', 'cd sub && pytest', 'python3 -m pytest', 'make test']
  const seen = world($, on, {
    tries: commands.map(command => ({ tool: 'Bash', command })),
    answer: 'No',
    files: {
      '/home/.claude/dispatch-pro-tests.json':
        '{"/project": ["pytest"], "/other": ["make test"]}',
    },
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.asked.length).toBe(commands.length)
  expect(seen.verdicts).toEqual(Array(commands.length).fill('deny'))
})

test('a yes still counts if the choice cannot be saved', async ($, on) => {
  const seen = world($, on, {
    tries: [{ tool: 'Bash', command: 'pytest' }],
    answer: "Yes, and don't ask again",
    isReadOnlyHome: true,
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['allow'])
  expect(seen.toasts[0]).toContain("couldn't save")
})

test("the person's deny rule beats a remembered approval", async ($, on) => {
  const seen = world($, on, {
    tries: [{ tool: 'Bash', command: 'pytest' }],
    rule: 'deny',
    files: { '/home/.claude/dispatch-pro-tests.json': '{"/project": ["pytest"]}' },
  })

  await turn($, 't1', 'a simple lookup')

  expect(seen.verdicts).toEqual(['deny'])
})

test('worker_can_edit starts the editing worker and does not guard it', async ($, on) => {
  const seen = world($, on, {
    canEdit: true, tries: [{ tool: 'Write' }, { tool: 'Bash', command: 'rm x' }], rule: 'allow',
  })

  await turn($, 't1', 'a simple edit')

  expect(seen.types).toEqual(['dispatch-pro:quick-edit'])
  expect(seen.verdicts).toEqual(['allow', 'allow'])
  expect(seen.main).toEqual([])
})

test("the main model's and other agents' tool calls are left alone", async ($, on) => {
  world($, on, { rule: 'allow' })

  const main = await $.tool.check({ tool: 'Bash', input: { command: 'rm x' } })
  const other = await $.tool.check({ tool: 'Write', input: {}, agentId: 'explore-1' })

  expect([main.decision, other.decision]).toEqual(['allow', 'allow'])
})

test('a worker this copy did not start is still held to reading', async ($, on) => {
  on('agent.list', () => ({
    value: [{ id: 'old', type: 'dispatch-pro:quick' } as never],
  }))
  on('tool.check', () => ({ decision: 'allow' }))

  const verdict = await $.tool.check({ tool: 'Write', input: {}, agentId: 'old' })

  expect(verdict.decision).toBe('deny')
})

// --- the savings estimate ----------------------------------------------------

// 100k tokens of chat on Opus 5.5 (cached read $0.20, one-hour write $8, output
// $20) against a Haiku 5.5 request of 1000 in, 5000 written, 200 out.
//   Opus:  1.652 requests * 100000*0.20 + 1040*8 + 324*20 = $0.047840, times 0.6 = $0.028704
//   Haiku: 1000*0.10 + 5000*0.20 + 200*0.5               = $0.001200
// The request shows 800 characters, taken as 200 tokens on the selected model.
const PRICED = {
  chatTokens: 100_000,
  usage: { input: 1000, write: 5000, output: 200 },
  wrote: 'x'.repeat(800),
}

test('an answered prompt adds to the saving in the status line', async ($, on) => {
  const seen = world($, on, PRICED)

  await turn($, 't1', 'a simple lookup')
  expect(seen.status.at(-1)).toBe('answered by claude-haiku-5-5 · est. saved $0.0275')

  await turn($, 't2', 'a simple lookup')
  expect(seen.status.at(-1)).toBe('answered by claude-haiku-5-5 · est. saved $0.0550')

  await turn($, 't3', 'a hard design question')
  expect(seen.status.at(-1)).toBe(`${MAIN} answering · est. saved $0.0550`)
})

test('a handback counts as a loss', async ($, on) => {
  const seen = world($, on, { ...PRICED, reply: 'HANDBACK' })

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(seen.status.at(-1)).toBe(`${MAIN} answering · est. net loss $0.0012`)
  expect(report.text).toContain('Handed back (a loss):   1, costing $0.0012')
  expect(report.text).toContain('Answered by the worker: 0')
  expect(report.text).toContain('Estimated net loss: $0.0012')
})

test('a forced handback updates the status line with the loss', async ($, on) => {
  const seen = world($, on, { ...PRICED, reply: 'HANDBACK' })

  await turn($, 't1', 'quick: a simple edit')

  expect(seen.status.at(-1)).toBe('handed back by claude-haiku-5-5 · est. net loss $0.0012')
})

test('a report sent from inside the last request still counts its cost', async ($, on) => {
  const seen = world($, on, { ...PRICED, isReportedMidStep: true })

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(seen.status.at(-1)).toBe('answered by claude-haiku-5-5 · est. saved $0.0275')
  expect(report.text).toContain('the worker cost              $0.0012')
})

test('a one-request handback counts even when it reports mid-request', async ($, on) => {
  const seen = world($, on, { ...PRICED, reply: 'HANDBACK', isReportedMidStep: true })

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(report.text).toContain('Handed back (a loss):   1, costing $0.0012')
  expect(seen.status.at(-1)).toBe(`${MAIN} answering · est. net loss $0.0012`)
})

test('a failed worker counts as a loss', async ($, on) => {
  world($, on, { ...PRICED, status: 'failed' })

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(report.text).toContain('Failed or stopped:      1, costing $0.0012')
})

test('a chat with no response yet is sized by the local count', async ($, on) => {
  world($, on, { ...PRICED, chatTokens: undefined, countedTokens: 100_000 })

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(report.text).toContain('your model would have cost  ~$0.0287')
})

test('/savings breaks the total down and calls it an estimate', async ($, on) => {
  world($, on, PRICED)

  await turn($, 't1', 'a simple lookup')
  const report = await $.command.run({ command: 'savings' } as never)

  expect(report.text).toContain('an estimate, not a bill')
  expect(report.text).toContain('your model would have cost  ~$0.0287')
  expect(report.text).toContain('the worker cost              $0.0012')
  expect(report.text).toContain('Estimated net saving: $0.0275')
})

test('the total starts again after /clear and returns on /resume', async ($, on) => {
  const script: Script = { ...PRICED }
  const seen = world($, on, script)

  await turn($, 't1', 'a simple lookup')
  script.sessionId = 'session-2'
  await turn($, 't2', 'a hard design question')
  expect(seen.status.at(-1)).toBe(`${MAIN} answering`)

  script.sessionId = 'session-1'
  const report = await $.command.run({ command: 'savings' } as never)
  expect(report.text).toContain('Estimated net saving: $0.0275')
})
