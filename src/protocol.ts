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
  /** Plain text; the stored list leaves it out. */
  description?: string
}

/** Connection state the worker keeps in storage under `status`. */
export type BridgeStatus = {
  state: 'connecting' | 'online' | 'offline' | 'no_token' | 'logged_out'
  message?: string
  /** ms since the epoch of the last full list. */
  syncedAt?: number
  portal?: string
}

export type Comment = { id: number; author: string; text: string; date: string; system: boolean }

export type TaskDetail = { task: Task; comments: Comment[] }

export type Project = { id: string; name: string; hostId: string | null }

export {}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging
  interface PluginRequests {
    'tasks.refresh': { input: Record<string, never>; output: { count: number } }
    'task.detail': { input: { id: string }; output: TaskDetail }
    'task.seen': { input: { id: string }; output: null }
    'task.start': {
      input: { id: string; projectId: string; hostId?: string | null }
      output: { workspaceId: string; surface?: 'chat' | 'terminal'; note?: string }
    }
    'projects.list': { input: Record<string, never>; output: Project[] }
    'token.save': { input: { token: string }; output: BridgeStatus }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging
  interface PluginPanelEvents {
    /** A task changed; the list in storage is already updated. */
    'task.changed': { id: string; kind: string }
  }
}
