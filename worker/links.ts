// Which Orca worktrees belong to which task: the ones the plugin named
// b24-<id>-…, and the ones it remembers creating (their name may change).
import type { Link, Links } from '../src/protocol.ts'

export type Workspace = {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  path: string
  branch: string | null
}

const taskName = /(?:^|\/)b24-(\d+)(?=-|$)/

/** `remembered` maps a task id to what creating its worktree returned: the
 *  plugin API's workspace id, or the CLI's "<repo>::<path>". */
export function computeLinks(workspaces: Workspace[], remembered: Record<string, string>): Links {
  const links: Links = {}
  for (const w of workspaces) {
    if (w.kind !== 'worktree') continue
    const ids = new Set<string>()
    for (const text of [w.branch ?? '', w.path]) {
      const m = taskName.exec(text.replace(/\\/g, '/'))
      if (m) ids.add(m[1])
    }
    for (const [id, ref] of Object.entries(remembered)) {
      if (ref === w.id || ref.endsWith(`::${w.path}`)) ids.add(id)
    }
    const link: Link = { workspaceId: w.id, name: w.name, ...(w.project ? { project: w.project } : {}) }
    for (const id of ids) (links[id] ??= []).push(link)
  }
  return links
}
