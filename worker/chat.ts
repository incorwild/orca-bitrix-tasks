// Starting the agent as a chat. The plugin host API always starts agents in a
// terminal, so this goes through Orca's own CLI, whose `worktree create` takes
// --surface chat.
import { execFile } from 'node:child_process'

export type ChatLaunch = {
  worktreeId: string
  surface: 'chat' | 'terminal'
  /** Why it is not a chat, or what went partly wrong. */
  note?: string
}

/** The CLI inside the app that runs this worker (workers run on Orca's own
 *  binary), else `orca` from PATH. `setting` wins when the person set one. */
export function orcaCliPath(setting: string, execPath: string): string {
  if (setting.trim()) return setting.trim()
  const app = /^(.*?\.app)\/Contents\//.exec(execPath)?.[1]
  return app ? `${app}/Contents/Resources/bin/orca` : 'orca'
}

export function chatArgs(o: {
  projectId: string
  name: string
  agent: string
  prompt: string
  /** Another Orca (a paired server, by name); empty for this computer. */
  environment?: string
  /** The ref the branch starts from, e.g. origin/test; empty for the repo's default. */
  base?: string
}): string[] {
  return [
    'worktree', 'create',
    ...(o.environment ? ['--environment', o.environment] : []),
    '--repo', `id:${o.projectId}`,
    '--name', o.name,
    ...(o.base ? ['--base-branch', o.base] : []),
    '--agent', o.agent,
    '--prompt', o.prompt,
    '--surface', 'chat',
    // As the plugin API does: setup follows the project's settings and approvals.
    '--setup', 'inherit',
    '--no-parent',
    // Another computer's window is not the one in front of the person.
    ...(o.environment ? [] : ['--activate']),
    '--json'
  ]
}

/** Runs an Orca CLI command that answers with --json and returns its `result`. */
export function orcaJson<T>(cli: string, args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    execFile(cli, [...args, '--json'], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error?.code === 'ENOENT') return reject(new NoCliError(`не найдена программа ${cli}`))
      try {
        const answer = JSON.parse(stdout) as { ok?: boolean; result?: T; error?: { message?: string } }
        if (!answer.ok) return reject(new Error(answer.error?.message || 'Orca отказала'))
        resolve(answer.result as T)
      } catch {
        reject(new Error(`Orca CLI: ${error?.message ?? 'ответ не разобран'}`))
      }
    })
  })
}

/** What `orca worktree create --json` printed. Throws with Orca's message on a refusal. */
export function parseLaunch(stdout: string): ChatLaunch {
  const answer = JSON.parse(stdout) as {
    ok?: boolean
    error?: { message?: string; code?: string }
    result?: {
      worktree?: { id?: string }
      launch?: {
        worktreeId?: string
        warning?: string
        outcome?: { kind?: string }
        receipt?: { detail?: string }
        prompt?: { outcome?: string }
      }
    }
  }
  if (!answer.ok) throw new Error(answer.error?.message || answer.error?.code || 'Orca отказала без объяснения')
  const launch = answer.result?.launch
  const surface = launch?.outcome?.kind === 'structured' ? 'chat' : 'terminal'
  const notes = [
    surface === 'terminal' ? `открыт терминал, а не чат${launch?.receipt?.detail ? `: ${launch.receipt.detail}` : ''}` : '',
    launch?.prompt?.outcome === 'not-delivered' ? 'задача не дошла до агента' : '',
    launch?.warning ?? ''
  ].filter(Boolean)
  return {
    worktreeId: launch?.worktreeId ?? answer.result?.worktree?.id ?? '',
    surface,
    ...(notes.length ? { note: notes.join('; ') } : {})
  }
}

/** Thrown when there is no CLI to run, so nothing was created. */
export class NoCliError extends Error {}

export function createChatWorktree(cli: string, args: string[], signal?: AbortSignal): Promise<ChatLaunch> {
  return new Promise((resolve, reject) => {
    execFile(cli, args, { timeout: 90_000, maxBuffer: 8 * 1024 * 1024, signal }, (error, stdout) => {
      if (error?.code === 'ENOENT') return reject(new NoCliError(`не найдена программа ${cli}`))
      // A refusal exits non-zero but still prints the JSON with the reason.
      if (stdout.trim().startsWith('{')) {
        try {
          return resolve(parseLaunch(stdout))
        } catch (e) {
          return reject(e)
        }
      }
      reject(
        new Error(
          error?.killed
            ? 'Orca не ответила вовремя. Проверьте, не создался ли worktree, прежде чем повторять.'
            : `Orca CLI: ${error?.message ?? 'пустой ответ'}`
        )
      )
    })
  })
}
