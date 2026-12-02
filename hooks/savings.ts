// The savings estimate: what the selected model would likely have cost for a
// delegated prompt, minus what the worker did cost. Pure arithmetic.
import type { TurnUsage } from 'claude-code'

export const PRICES_AS_OF = '2026-11-30'

// A worker request: what the API reported, and how many characters it showed
// (reply text and tool calls, not thinking).
export type Step = TurnUsage & { shownChars: number }

type Rate = {
  input: number
  write5m: number
  write1h: number
  read: number
  output: number
  over100k?: Rate
}

const rate = (input: number, write5m: number, write1h: number, read: number, output: number): Rate =>
  ({ input, write5m, write1h, read, output })

// API list prices, USD per million tokens, from
// platform.claude.com/docs/en/about-claude/pricing on PRICES_AS_OF.
// Keys match by substring of the model id; the longest match wins.
const PRICES: Record<string, Rate> = {
  'fable-5-2': rate(8, 10, 16, 0.2, 40),
  'mythos-5-2': rate(8, 10, 16, 0.2, 40),
  'fable-5-1': rate(10, 12.5, 20, 0.25, 50),
  'mythos-5-1': rate(10, 12.5, 20, 0.25, 50),
  'fable-5': rate(10, 12.5, 20, 1, 50),
  'mythos-5': rate(10, 12.5, 20, 1, 50),
  'opus-5-5': rate(4, 5, 8, 0.2, 20),
  'opus-5': rate(5, 6.25, 10, 0.5, 25),
  'opus-4-8': rate(5, 6.25, 10, 0.5, 25),
  'opus-4-7': rate(5, 6.25, 10, 0.5, 25),
  'opus-4-6': rate(5, 6.25, 10, 0.5, 25),
  'opus-4-5': rate(5, 6.25, 10, 0.5, 25),
  'opus-4-1': rate(15, 18.75, 30, 1.5, 75),
  'opus-4-2025': rate(15, 18.75, 30, 1.5, 75),
  'sonnet-5-5': rate(2, 2.5, 4, 0.1, 10),
  'sonnet-5': rate(2, 2.5, 4, 0.2, 10),
  'sonnet-4': rate(3, 3.75, 6, 0.3, 15),
  'haiku-5-5': { ...rate(0.1, 0.125, 0.2, 0.01, 0.5), over100k: rate(0.5, 0.625, 1, 0.05, 2.5) },
  'haiku-4-5': rate(1, 1.25, 2, 0.1, 5),
}

function rateFor(model: string, promptTokens: number) {
  const id = model.toLowerCase()
  const key = Object.keys(PRICES)
    .filter(name => id.includes(name))
    .sort((a, b) => b.length - a.length)[0]
  const found = key === undefined ? undefined : PRICES[key]
  return promptTokens > 100_000 ? (found?.over100k ?? found) : found
}

// One request as the API reported it. A cache write of unstated lifetime is
// charged at the dearer one-hour price.
function requestCost(use: TurnUsage) {
  const written = use.cache_creation_input_tokens
  const price = rateFor(use.model, use.input_tokens + written + use.cache_read_input_tokens)
  if (price === undefined) return undefined
  const short = use.ephemeral_5m_input_tokens ?? 0
  const dollars =
    use.input_tokens * price.input +
    short * price.write5m +
    Math.max(written - short, 0) * price.write1h +
    use.cache_read_input_tokens * price.read +
    use.output_tokens * price.output
  return dollars / 1_000_000
}

export function workerCost(steps: readonly TurnUsage[]) {
  let total = 0
  for (const step of steps) {
    const cost = requestCost(step)
    if (cost === undefined) return undefined
    total += cost
  }
  return total
}

// How much your model spends on a job, each figure a straight line (a + b × x)
// in what the worker did with the same job. Fitted by least squares to 68 side by
// side runs on 2026-12-01: 37 on Sonnet 5.5 and 31 on Opus 5.5, in chats of about
// 50k and 165k tokens, all read-only tasks and test runs at medium effort.
type Line = readonly [a: number, b: number]
type Fit = {
  requests: Line  // x: the worker's requests
  newTokens: Line // x: tokens new to the worker after its first request
  output: Line    // x: tokens the worker showed (not Haiku's own output count)
}
const SONNET: Fit = { requests: [1.675, 0.108], newTokens: [793, 0.314], output: [231, 0.352] }
const OPUS: Fit = { requests: [1.426, 0.226], newTokens: [1040, 0.14], output: [115, 1.045] }
const mean = (x: Line, y: Line): Line => [(x[0] + y[0]) / 2, (x[1] + y[1]) / 2]
const OTHER: Fit = { // not measured: halfway between the two
  requests: mean(SONNET.requests, OPUS.requests),
  newTokens: mean(SONNET.newTokens, OPUS.newTokens),
  output: mean(SONNET.output, OPUS.output),
}
const fitFor = (model: string) => {
  const id = model.toLowerCase()
  return id.includes('sonnet') ? SONNET : id.includes('opus') ? OPUS : OTHER
}

// You asked for an estimate that errs low. Scaled by this, no measured setup came
// out above the real cost, and 8 of 68 single jobs did.
const LEAN = 0.6

export type Main = { model: string; chatTokens: number }

// What the selected model would likely have cost to do the same job: it rereads
// the chat from cache on each request, writes new text to the one-hour cache,
// and pays for its output.
export function mainEstimate(steps: readonly Step[], main: Main) {
  const sum = (xs: readonly number[]) => xs.reduce((total, x) => total + x, 0)
  const later = steps.slice(1).map(s => s.input_tokens + s.cache_creation_input_tokens)
  const shown = sum(steps.map(s => s.shownChars)) / 4 // about four characters a token
  const at = ([a, b]: Line, x: number) => Math.max(a + b * x, 0)
  const fit = fitFor(main.model)
  const requests = Math.max(at(fit.requests, steps.length), 1)
  const newTokens = at(fit.newTokens, sum(later))
  const output = at(fit.output, shown)
  const price = rateFor(main.model, main.chatTokens + newTokens)
  if (price === undefined || main.chatTokens <= 0) return undefined // nothing to go on
  const dollars =
    requests * main.chatTokens * price.read + newTokens * price.write1h + output * price.output
  return (dollars * LEAN) / 1_000_000
}

export type Outcome = 'answered' | 'handedBack' | 'lost'

export type Ledger = {
  answered: number
  handedBack: number
  lost: number
  unpriced: number
  mainWouldCost: number // answered prompts only
  answeredCost: number
  handedBackCost: number
  lostCost: number
}

export const EMPTY: Ledger = {
  answered: 0, handedBack: 0, lost: 0, unpriced: 0,
  mainWouldCost: 0, answeredCost: 0, handedBackCost: 0, lostCost: 0,
}

// A hand-back or a failure saved nothing: its whole cost is a loss.
export function addJob(
  ledger: Ledger,
  outcome: Outcome,
  steps: readonly Step[],
  main: Main,
): Ledger {
  if (steps.length === 0) return ledger
  const spent = workerCost(steps)
  const instead = outcome === 'answered' ? mainEstimate(steps, main) : 0
  if (spent === undefined || instead === undefined) {
    return { ...ledger, unpriced: ledger.unpriced + 1 }
  }
  const next = { ...ledger, [outcome]: ledger[outcome] + 1 }
  if (outcome === 'answered') {
    next.mainWouldCost += instead
    next.answeredCost += spent
  } else if (outcome === 'handedBack') next.handedBackCost += spent
  else next.lostCost += spent
  return next
}

export const net = (ledger: Ledger) =>
  ledger.mainWouldCost - ledger.answeredCost - ledger.handedBackCost - ledger.lostCost

const money = (dollars: number) => `$${Math.abs(dollars).toFixed(4)}`

// The running total for the status line; nothing until it shows at four places.
export function total(ledger: Ledger) {
  const sum = net(ledger)
  if (Math.abs(sum) < 0.00005) return undefined
  return sum > 0 ? `est. saved ${money(sum)}` : `est. net loss ${money(sum)}`
}

export function breakdown(ledger: Ledger) {
  const sum = net(ledger)
  const lines = [
    'Savings this session (an estimate, not a bill)',
    '',
    `Answered by the worker: ${ledger.answered}`,
    `  your model would have cost  ~${money(ledger.mainWouldCost)}`,
    `  the worker cost              ${money(ledger.answeredCost)}`,
    `Handed back (a loss):   ${ledger.handedBack}, costing ${money(ledger.handedBackCost)}`,
    `Failed or stopped:      ${ledger.lost}, costing ${money(ledger.lostCost)}`,
    ...(ledger.unpriced > 0 ? [`Not counted (no price or chat size to go on): ${ledger.unpriced}`] : []),
    '',
    sum >= 0 ? `Estimated net saving: ${money(sum)}` : `Estimated net loss: ${money(sum)}`,
    '',
    `API list prices as of ${PRICES_AS_OF}; on a subscription no dollars are charged.`,
    "What your model would have cost is predicted from measured runs on Sonnet 5.5",
    'and Opus 5.5, then scaled down to 60% so it errs low. In testing, totals ran',
    "from 7% to 44% under the real cost. Prompt suggestions aren't counted.",
  ]
  return lines.join('\n')
}
