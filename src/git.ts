// Git facts, best-effort: remote, branch, and commit for a directory.
// Decoration only — a missing repo or git binary never blocks a court
// operation, and every caller treats nulls as "unknown".

import { execFile } from 'node:child_process'
import { hostname } from 'node:os'

export interface GitFacts {
  remote: string | null
  branch: string | null
  commit: string | null
}

const NO_GIT: GitFacts = { remote: null, branch: null, commit: null }
const TIMEOUT_MS = 5000

function run(cwd: string, args: string[]): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>()
  try {
    execFile(
      args[0],
      args.slice(1),
      { cwd, timeout: TIMEOUT_MS, maxBuffer: 1 << 20, encoding: 'utf8' },
      (error, stdout) => {
        resolve(error === null ? stdout.trim() || null : null)
      },
    )
  } catch {
    resolve(null)
  }
  return promise
}

export async function gitFacts(cwd: string): Promise<GitFacts> {
  const [remote, branch, commit] = await Promise.all([
    run(cwd, ['git', 'remote', 'get-url', 'origin']),
    run(cwd, ['git', 'rev-parse', '--abbrev-ref', 'HEAD']),
    run(cwd, ['git', 'rev-parse', 'HEAD']),
  ])
  return { remote, branch, commit }
}

// The device names itself after the machine it runs on, best-effort.
export async function hostnameBestEffort(): Promise<string | null> {
  return hostname() || null
}

export { NO_GIT }
