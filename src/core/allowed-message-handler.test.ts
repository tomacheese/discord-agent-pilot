import { describe, expect, it, vi } from 'vitest'
import { openRegistryDb } from '../registry/db.js'
import { insertSession, type SessionRow } from '../registry/sessions.js'
import type { ExecFunction } from '../tmux/list-sessions.js'
import type { InputDeliveryDependencies } from './input-delivery-worker.js'
import { makeFakeProcRoot, writeFakeProcess } from '../test-utils/fake-proc.js'
import { waitFor } from '../test-utils/wait-for.js'
import { handleAllowedMessage } from './allowed-message-handler.js'

function makeSessionRow(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 'session-1',
    threadId: 'thread-1',
    parentChannelId: 'channel-1',
    tmuxSession: 'tmux-1',
    tmuxPanePid: '1234',
    tmuxPaneId: '%7',
    claudePid: '300',
    claudeStartTicks: 5000,
    cwd: '/mnt/ssd/repos/example',
    configDir: '/host/claude-config',
    jsonlPath: '/host/claude-config/projects/x/session-1.jsonl',
    jsonlOffset: 0,
    status: 'discovered',
    threadNameSource: 'fallback',
    lastActionSummary: '',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  }
}

/** Dependencies whose fake `/proc` hosts the live claude process (pid 300) of the default session row. */
function makeDependencies(exec: ExecFunction): InputDeliveryDependencies {
  const procRoot = makeFakeProcRoot()
  writeFakeProcess(procRoot, '300', { comm: 'claude', startTicks: 5000 })
  return {
    db: openRegistryDb(':memory:'),
    exec,
    socketPath: '/tmp/tmux-host/default',
    procRoot,
  }
}

describe('handleAllowedMessage', () => {
  it('does not queue when no session matches the threadId', () => {
    const exec = vi.fn<ExecFunction>().mockResolvedValue('')
    const dependencies = makeDependencies(exec)

    handleAllowedMessage(dependencies, 'unknown-thread', 'hi')

    const rows = dependencies.db.prepare('SELECT * FROM input_queue').all()
    expect(rows).toHaveLength(0)
    expect(exec).not.toHaveBeenCalled()
  })

  it('does not queue when the matching session is closed', () => {
    const exec = vi.fn<ExecFunction>().mockResolvedValue('')
    const dependencies = makeDependencies(exec)
    insertSession(dependencies.db, makeSessionRow({ status: 'closed' }))

    handleAllowedMessage(dependencies, 'thread-1', 'hi')

    const rows = dependencies.db.prepare('SELECT * FROM input_queue').all()
    expect(rows).toHaveLength(0)
    expect(exec).not.toHaveBeenCalled()
  })

  it('does not queue whitespace-only content', () => {
    const exec = vi.fn<ExecFunction>().mockResolvedValue('')
    const dependencies = makeDependencies(exec)
    insertSession(dependencies.db, makeSessionRow())

    handleAllowedMessage(dependencies, 'thread-1', ' '.repeat(3))

    const rows = dependencies.db.prepare('SELECT * FROM input_queue').all()
    expect(rows).toHaveLength(0)
    expect(exec).not.toHaveBeenCalled()
  })

  it('does not queue empty content', () => {
    const exec = vi.fn<ExecFunction>().mockResolvedValue('')
    const dependencies = makeDependencies(exec)
    insertSession(dependencies.db, makeSessionRow())

    handleAllowedMessage(dependencies, 'thread-1', '')

    const rows = dependencies.db.prepare('SELECT * FROM input_queue').all()
    expect(rows).toHaveLength(0)
    expect(exec).not.toHaveBeenCalled()
  })

  it('queues non-empty content and triggers delivery', async () => {
    const exec = vi.fn<ExecFunction>().mockResolvedValue('')
    const dependencies = makeDependencies(exec)
    insertSession(dependencies.db, makeSessionRow())

    handleAllowedMessage(dependencies, 'thread-1', 'hello')

    const rows = dependencies.db
      .prepare('SELECT body, state FROM input_queue')
      .all() as { body: string; state: string }[]
    expect(rows).toHaveLength(1)
    expect(rows[0].body).toBe('hello')

    await waitFor(() => {
      const row = dependencies.db
        .prepare('SELECT state FROM input_queue LIMIT 1')
        .get() as { state: string }
      return row.state === 'sent'
    })
  })
})
