// The branch and worktree name of a task: a few English words, with no number
// or prefix. A one-shot `claude -p` call translates the title; if it cannot,
// the title is transliterated.
import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { slugFromTitle } from './lib.ts'

const MAX_LEN = 40

/** A usable name out of what the model answered, or null: kebab-case ASCII
 *  words, two to six of them, nothing else. */
export function cleanBranchName(raw: string): string | null {
  for (const line of raw.split('\n')) {
    // "Here is a name:" is chatter, not the answer.
    if (!line.trim() || line.includes(':') || /^```/.test(line.trim())) continue
    if (/[а-яё]/i.test(line)) return null // the answer is still in Russian
    const slug = line
      .toLowerCase()
      .replace(/^[`'"\s*-]+|[`'".\s*]+$/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
    const words = slug.split('-').filter(Boolean)
    if (words.length < 2 || words.length > 6) return null
    let cut = slug
    if (slug.length > MAX_LEN) {
      // Never end in half a word.
      cut = slug.slice(0, MAX_LEN)
      const at = cut.lastIndexOf('-')
      if (slug[MAX_LEN] !== '-' && at > 0) cut = cut.slice(0, at)
    }
    cut = cut.replace(/-+$/, '')
    return cut.length >= 5 ? cut : null
  }
  return null
}

const PROMPT =
  'Reply with ONLY a git branch name: 2 to 5 English words in lowercase kebab-case that summarize this task title ' +
  'of a Russian school-management web application ("корпус" is a building). No quotes, no explanation. Title: '

function run(file: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    // From a neutral folder: a project's own instructions are not wanted here.
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 1 << 20, cwd: tmpdir() }, (error, stdout) =>
      resolve(error ? null : stdout)
    )
  })
}

/** The English name for `title`; `claudePath` overrides where to look for claude. */
export async function englishName(title: string, claudePath = ''): Promise<string> {
  // A path in the settings is the only one tried.
  const candidates = claudePath.trim()
    ? [claudePath.trim()]
    : ['claude', `${homedir()}/.local/bin/claude`, '/opt/homebrew/bin/claude', '/usr/local/bin/claude']
  for (const bin of candidates) {
    // No session file, no MCP servers, no skills: a naming call leaves nothing
    // in the person's session history and starts faster. The prompt comes last,
    // after a flag that takes no value (--mcp-config takes a list).
    const out = await run(
      bin,
      ['-p', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', `${PROMPT}${title.slice(0, 300)}`],
      30_000
    )
    if (out === null) continue
    const name = cleanBranchName(out)
    if (name) return name
    break // it answered, but not with a name: another binary will not do better
  }
  return slugFromTitle(title)
}
