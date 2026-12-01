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
  }
  let running: string | undefined

  mock.clock(on)
  on('process.run', async (_, e) => {
    let stdout = ''
    let stderr = ''
    if (e.init?.stdin !== undefined) {
      const { prompt } = JSON.parse(e.init.stdin)
      seen.scored.push(prompt)
      const quick = prompt.includes('simple') || prompt.trim().startsWith('!quick')
      stdout = JSON.stringify({ quick, show: !prompt.includes('quiet') })
      stderr = script.scorerError ?? ''
    } else if (running !== undefined) {
      const agentId = running
      running = undefined
      // The worker's own request, which tells the mod which model ran it.
      await step($, 'worker-turn', 0, agentId)
      const result = await $.agent.report({
        agentId,
        subagentType: 'dispatch-pro:quick',
        provider: { kind: 'plugin', name: 'dispatch-pro' } as never,
        status: script.status ?? 'completed',
        text: script.reply ?? 'found it',
      })
      seen.consumed.push(result.consumed !== undefined)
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
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.step', async function* (_, e) {
    if (e.agentId === undefined) seen.main.push(e.turnId)
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'from the selected model',
      toolUses: [],
      stopReason: 'end_turn' as const,
      usage: e.agentId?.startsWith('w')
        ? {
            model: 'claude-haiku-5-5',
            input_tokens: 1,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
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
