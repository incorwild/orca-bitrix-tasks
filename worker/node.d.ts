// Just the Node built-ins the worker uses, so `tsc` needs no @types/node.
declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function mkdir(path: string, options: { recursive: boolean; mode?: number }): Promise<unknown>
  export function writeFile(path: string, data: string, options: { mode?: number }): Promise<void>
}
declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal; cwd?: string },
    callback: (error: (Error & { code?: string | number; killed?: boolean }) | null, stdout: string, stderr: string) => void
  ): unknown
}
declare const process: { execPath: string }
