// The panel ↔ worker contract and the shapes b24bridge returns, shared by
// src/panel.tsx and worker/main.ts.

/** A task as b24bridge returns it from /tasks, /task/{id} and in events
 *  (the bridge's tasks.View). */
export type Task = {
  id: number
  title: string
  /** new, pending, in_progress, review, completed, deferred, declined */
  status: string
  my_role?: string
  url: string
  chat_id?: number
  deadline?: string
  priority?: number
  activity_date?: string
  created_date?: string
  changed_date?: string
  closed_date?: string
  responsible_id?: number
  responsible?: string
  accomplices?: number[]
  auditors?: number[]
  creator_id?: number
  creator?: string
  group_id?: number
  group?: string
  /** Kanban column in the group, by name. */
  stage?: string
  /** Plain text; the stored list leaves it out. */
  description?: string
  /** Of a single task only: each top item is a checklist with its points. */
  checklists?: CheckItem[]
  /** The checklists could not be read (they may exist). */
  checklist_error?: string
}

export type CheckItem = { title: string; done: boolean; important?: boolean; items?: CheckItem[] }

/** Connection state the worker keeps in storage under `status`. */
export type BridgeStatus = {
  state: 'connecting' | 'online' | 'offline' | 'no_token' | 'logged_out'
  message?: string
  /** ms since the epoch of the last full list. */
  syncedAt?: number
  portal?: string
}

export type Comment = { id: number; author: string; text: string; date: string; system: boolean }

export type TaskDetail = { task: Task; comments: Comment[]; proposal?: Proposal; result?: TaskResult; bitrixResults?: BitrixResult[] }

/** An Orca worktree where a task is being worked on. */
/** workspaceId is empty for a worktree this Orca does not list (it runs on `where`). */
export type Link = { workspaceId: string; name: string; project?: string; where?: string }
/** Kept in storage under `links`, by task id. */
export type Links = Record<string, Link[]>

/** What a deadline estimate gives (the bridge's tasks.Estimate). */
export type Estimate = {
  hours: number
  days: number
  deadline: string
  can_set: boolean
  set: boolean
  reason?: string
}

/** What was done for a task: the agent's summary, which the person can edit. */
export type TaskResult = { text: string; branch?: string; by: 'agent' | 'user'; updated_at: string; posted_at?: string }

/** An entry of the task's own "Результат" block in Bitrix24. */
export type BitrixResult = { id: number; created_by: number; created_at: string; text: string }

/** An agent's estimate waiting for the person to set the deadline. */
export type Proposal = { hours: number; note?: string; preview: Estimate }

export type Project = { id: string; name: string; hostId: string | null }

export {}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging
  interface PluginRequests {
    'tasks.refresh': { input: Record<string, never>; output: { count: number } }
    'task.detail': { input: { id: string }; output: TaskDetail }
    'task.seen': { input: { id: string }; output: null }
    'task.start': {
      input: { id: string; projectId: string; projectName?: string; hostId?: string | null; environment?: string }
      output: { workspaceId: string; surface?: 'chat' | 'terminal'; note?: string }
    }
    'projects.list': { input: { environment?: string }; output: Project[] }
    /** Names of the paired Orca servers agents can run on. */
    'agents.where': { input: Record<string, never>; output: string[] }
    'links.sync': { input: Record<string, never>; output: null }
    'result.save': { input: { id: string; text: string }; output: TaskResult }
    /** Writes the text into the task's own result block in Bitrix24. */
    'result.post': { input: { id: string; text: string }; output: { comment_id: number } }
    'workspace.show': { input: { workspaceId: string }; output: null }
    'task.reply': { input: { id: string; text: string }; output: null }
    'deadline.preview': { input: { id: string; hours: number }; output: Estimate }
    'deadline.set': { input: { id: string; hours: number; deadline: string }; output: Estimate }
    'token.save': { input: { token: string }; output: BridgeStatus }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging
  interface PluginPanelEvents {
    /** A task changed; the list in storage is already updated. */
    'task.changed': { id: string; kind: string }
    /** The outcome of moving a task's stage after its agent started. */
    'task.stage': { id: string; stage?: string; previous?: string; note?: string }
  }
}
