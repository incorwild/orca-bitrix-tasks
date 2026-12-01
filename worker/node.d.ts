// Just the Node built-ins the worker uses, so `tsc` needs no @types/node.
declare module 'node:fs/promises' {
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
}
declare module 'node:os' {
  export function homedir(): string
}
