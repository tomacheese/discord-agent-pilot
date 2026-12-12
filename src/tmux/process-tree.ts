import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { readProcessStartTicks } from './proc.js'

/**
 * Reads the immediate child pids of `pid` via
 * `${procRoot}/<pid>/task/<pid>/children`. Returns an empty array if the
 * process has exited (`ENOENT`, the expected/common case during a process
 * tree walk). Any other error (e.g. a permission or I/O error) is logged
 * via `console.warn` before also returning an empty array, so a systemic
 * `/proc` read failure leaves a diagnostic trail instead of silently
 * truncating the walk.
 */
async function readChildPids(procRoot: string, pid: string): Promise<string[]> {
  try {
    const raw = await readFile(
      path.join(procRoot, pid, 'task', pid, 'children'),
      'utf8'
    )
    return raw
      .trim()
      .split(/\s+/)
      .filter((p) => p.length > 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`Failed to read child pids for pid ${pid}:`, error)
    }
    return []
  }
}

/**
 * Reads the command name of `pid` via `${procRoot}/<pid>/comm`. Returns an
 * empty string if the process has exited (`ENOENT`). Any other error is
 * logged via `console.warn` before also returning an empty string, for the
 * same reason as `readChildPids`.
 */
async function readComm(procRoot: string, pid: string): Promise<string> {
  try {
    const raw = await readFile(path.join(procRoot, pid, 'comm'), 'utf8')
    return raw.trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`Failed to read comm for pid ${pid}:`, error)
    }
    return ''
  }
}

/**
 * Searches `rootPid` and its descendant processes (breadth-first, via
 * `/task/<pid>/children`) for a process named `claude`. Returns that
 * process's pid, or undefined if none is found.
 */
export async function findClaudeProcessPid(
  procRoot: string,
  rootPid: string
): Promise<string | undefined> {
  const queue: string[] = [rootPid]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const pid = queue.shift()
    if (pid === undefined || seen.has(pid)) continue
    seen.add(pid)
    if ((await readComm(procRoot, pid)) === 'claude') {
      return pid
    }
    queue.push(...(await readChildPids(procRoot, pid)))
  }
  return undefined
}

/**
 * Cheaply checks whether `pid` is still alive and still named `claude`, by
 * reading only that single pid's `comm` file (no process tree walk). Used
 * to invalidate a pane-level "already resolved" cache entry without paying
 * the cost of a full `findClaudeProcessPid` search: if the cached Claude
 * process has exited (or the pid was reused by an unrelated process), the
 * caller should treat the cache entry as stale and re-run full resolution.
 */
export async function isClaudeProcessAlive(
  procRoot: string,
  pid: string
): Promise<boolean> {
  return (await readComm(procRoot, pid)) === 'claude'
}

/**
 * Checks that `pid` is still the same `claude` process instance recorded
 * earlier: its `comm` is `claude` and its start time equals `startTicks`.
 * The start time distinguishes the original process from an unrelated
 * process that was later assigned the same pid. Costs two single-file reads
 * and never walks the process tree.
 *
 * Returns false if the process exits while being inspected (`ENOENT`); any
 * other read error propagates to the caller.
 */
export async function isClaudeProcessIdentityAlive(
  procRoot: string,
  pid: string,
  startTicks: number
): Promise<boolean> {
  if (!(await isClaudeProcessAlive(procRoot, pid))) return false
  try {
    return (await readProcessStartTicks(procRoot, pid)) === startTicks
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}
