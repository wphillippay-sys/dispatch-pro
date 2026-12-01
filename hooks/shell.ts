// Which shell commands count as "running the tests" for the read-only worker.
// Claude Code's own read-only check covers everything else; a test runner is
// never read-only, because it runs the project's code, so the user is asked.

// "cd some/dir && " in front, and trimming of the output behind.
const CD = /^cd +(?:"[^"$`\\]+"|'[^']+'|[\w@%+=:,./~-]+) +&& +/
const TRIM = /(?: +2>&1)?(?: *\| *(?:head|tail)(?: +-n)?(?: +-?\d+)?)?$/

// Anything that could chain, redirect or substitute a second command.
const SHELL_SYNTAX = /[;&|<>`$(){}\n\r\\]/

const RUNNERS = [
  /^pytest(?: |$)/,
  /^python(?:3(?:\.\d+)?)? +-m +(?:pytest|unittest)(?: |$)/,
  /^(?:npm|pnpm|yarn) +(?:run +)?test(?::[\w-]+)?(?: |$)/,
  /^cargo +test(?: |$)/,
  /^go +test(?: |$)/,
  /^make +test$/, // further words would be further targets
]

// The command without its output trimming, if it only runs tests.
export function testCommand(command: string) {
  const core = command.trim().replace(TRIM, '')
  const run = core.replace(CD, '')
  const isTest = !SHELL_SYNTAX.test(run) && RUNNERS.some(runner => runner.test(run))
  return isTest ? core : undefined
}
