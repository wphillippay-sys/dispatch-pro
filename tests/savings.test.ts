// The estimate's arithmetic and the test-command list on their own.
import { expect, test } from 'claude-code/testing'

import { addJob, EMPTY, mainEstimate, net, workerCost, type Step } from '../hooks/savings'
import { testCommand } from '../hooks/shell'

// Unless said otherwise a request shows exactly its output, four characters a token.
const use = (
  model: string, input: number, write: number, read: number, output: number,
  shownChars = output * 4,
): Step => ({
  model, input_tokens: input, cache_creation_input_tokens: write,
  cache_read_input_tokens: read, output_tokens: output, shownChars,
})
const near = (a: number | undefined, b: number) => expect(Math.abs(a! - b) < 1e-9).toBe(true)

test('worker cost uses each cache price', () => {
  const step = { ...use('claude-haiku-5-5', 10, 1000, 5000, 100), ephemeral_5m_input_tokens: 400 }
  near(workerCost([step]), (10 * 0.1 + 400 * 0.125 + 600 * 0.2 + 5000 * 0.01 + 100 * 0.5) / 1e6)
})

test('Haiku costs more above 100k tokens', () => {
  near(workerCost([use('claude-haiku-5-5', 100_001, 0, 0, 0)]), (100_001 * 0.5) / 1e6)
  near(workerCost([use('claude-haiku-5-5', 100_000, 0, 0, 0)]), (100_000 * 0.1) / 1e6)
})

// Sonnet 5.5: cached read $0.10, one-hour write $4, output $10.
test('the estimate follows the measured line for the selected model', () => {
  const steps = [
    use('claude-haiku-5-5', 2, 6000, 0, 100, 400),
    use('claude-haiku-5-5', 2, 298, 6000, 50, 400),
  ]
  const requests = 1.675 + 0.108 * 2
  const newTokens = 793 + 0.314 * 300 // what the second request added
  const output = 231 + 0.352 * 200    // 800 characters shown
  near(
    mainEstimate(steps, { model: 'claude-sonnet-5-5', chatTokens: 40_000 }),
    (0.6 * (requests * 40_000 * 0.1 + newTokens * 4 + output * 10)) / 1e6,
  )
})

test("the worker's thinking does not raise the estimate", () => {
  const main = { model: 'claude-sonnet-5-5', chatTokens: 40_000 }
  const quiet = mainEstimate([use('claude-haiku-5-5', 0, 0, 0, 10, 400)], main)
  const thoughtful = mainEstimate([use('claude-haiku-5-5', 0, 0, 0, 5000, 400)], main)
  expect(thoughtful).toBe(quiet)
})

test('a longer chat raises the estimate by the reread alone', () => {
  const steps = [use('claude-haiku-5-5', 0, 0, 0, 10, 0)]
  const at = (chatTokens: number) =>
    mainEstimate(steps, { model: 'claude-opus-5-5', chatTokens })!
  near(at(200_000) - at(100_000), (0.6 * 1.652 * 100_000 * 0.2) / 1e6)
})

test('an unmeasured model gets the halfway line at its own prices', () => {
  const steps = [use('claude-haiku-5-5', 0, 0, 0, 10, 0)]
  const requests = (1.675 + 1.426) / 2 + (0.108 + 0.226) / 2
  const newTokens = (793 + 1040) / 2
  const output = (231 + 115) / 2
  near(
    mainEstimate(steps, { model: 'claude-fable-5-2', chatTokens: 10_000 }),
    (0.6 * (requests * 10_000 * 0.2 + newTokens * 16 + output * 40)) / 1e6,
  )
})

test('a job with no known chat size is not guessed at', () => {
  const steps = [use('claude-haiku-5-5', 1, 0, 0, 1)]
  const ledger = addJob(EMPTY, 'answered', steps, { model: 'claude-sonnet-5-5', chatTokens: 0 })

  expect(ledger.unpriced).toBe(1)
  expect(net(ledger)).toBe(0)
})

test('a model with no list price is not guessed at', () => {
  const steps = [use('claude-haiku-5-5', 1, 0, 0, 1)]
  const main = { model: 'some-new-model', chatTokens: 1000 }
  const ledger = addJob(EMPTY, 'answered', steps, main)

  expect(ledger.unpriced).toBe(1)
  expect(net(ledger)).toBe(0)
})

test('test commands are recognised, and nothing chained onto them', () => {
  for (const ok of ['pytest', 'pytest -q tests/x.py', 'python -m pytest', 'python3.13 -m unittest',
    'npm test', 'npm run test:unit', 'pnpm test', 'yarn test', 'cargo test', 'go test ./...',
    'make test', 'cd /a/b && npm test']) {
    expect(testCommand(ok)).toBe(ok)
  }
  expect(testCommand('pytest -q 2>&1 | tail -n 5')).toBe('pytest -q')
  for (const no of ['rm -rf . && pytest', 'pytest; rm x', 'pytest & rm x', 'pytest\nrm x',
    'make test clean', 'make', 'npm run testx && x', 'pytestx', 'echo pytest', 'FOO=1 pytest',
    'cd x; pytest', 'cd $(rm x) && pytest', 'pytest | sh', 'pytest `rm x`', 'python3 test.py']) {
    expect(testCommand(no)).toBe(undefined)
  }
})
