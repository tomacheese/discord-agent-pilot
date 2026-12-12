import type { ForumChannel, TextChannel } from 'discord.js'
import { loadConfig } from './config/load.js'
import { openRegistryDb as openRegistryDatabase } from './registry/db.js'
import { createDiscordClient } from './discord/client.js'
import { createParentChannel } from './discord/parent-channel.js'
import { toAttachmentData } from './discord/attachment.js'
import { AmbiguityTracker } from './core/ambiguity.js'
import { ThreadStatusTracker } from './core/thread-status-tracker.js'
import {
  runDetectionCycle,
  type OrchestratorDependencies,
} from './core/orchestrator.js'
import {
  runLogSyncCycle,
  type LogSyncDependencies,
  type SendInput,
} from './core/log-sync-worker.js'
import {
  triggerInputDelivery,
  type InputDeliveryDependencies,
} from './core/input-delivery-worker.js'
import {
  findSessionIdsWithPendingInput,
  resetStaleSendingInputs,
} from './registry/input-queue.js'
import { handleAllowedMessage } from './core/allowed-message-handler.js'
import { defaultExec, resolveTmuxSocketPath } from './tmux/list-sessions.js'

const configPath = process.env.CONFIG_PATH ?? './config.yaml'
const config = loadConfig(configPath)
const database = openRegistryDatabase(
  process.env.DB_PATH ?? './data/registry.db'
)

/**
 * Wires up the Discord client (including the allowed-message input-queue
 * handler), fetches the configured parent channel, runs startup crash
 * recovery for `input_queue`, and starts the detection polling loop.
 */
async function main(): Promise<void> {
  const socketPath = resolveTmuxSocketPath(config.tmux.socketDir)

  const inputDeliveryDependencies: InputDeliveryDependencies = {
    db: database,
    exec: defaultExec,
    socketPath,
    procRoot: config.claude.procRoot,
  }

  const client = createDiscordClient(config, {
    onAllowedMessage: (message) => {
      handleAllowedMessage(
        inputDeliveryDependencies,
        message.channelId,
        message.content
      )
    },
  })

  await new Promise<void>((resolve, reject) => {
    client.once('ready', () => {
      resolve()
    })
    // config.yaml's discordToken takes precedence over DISCORD_TOKEN so a
    // deployment can choose either without the other silently overriding it.
    // The executor callback itself cannot be async, so a rejected login
    // promise is routed to `reject` via `.catch` instead of `await`.
    client.login(config.discordToken ?? process.env.DISCORD_TOKEN).catch(reject)
  })

  const rawChannel = await client.channels.fetch(config.parentChannel.id)
  if (!rawChannel || !('threads' in rawChannel)) {
    throw new Error(
      `Parent channel not found or unsupported: ${config.parentChannel.id}`
    )
  }
  const parentChannel = createParentChannel(
    rawChannel as ForumChannel | TextChannel,
    config.parentChannel.type
  )

  const dependencies: OrchestratorDependencies = {
    db: database,
    parentChannel,
    // Only a text parent channel can host the ambiguity Select menu
    // (ForumChannel has no `.send()`); forum deployments run without
    // human-assisted ambiguity resolution in Phase 1 (Global Constraints).
    promptChannel:
      config.parentChannel.type === 'text'
        ? (rawChannel as TextChannel)
        : undefined,
    ambiguityTracker: new AmbiguityTracker(),
    procRoot: config.claude.procRoot,
    socketPath,
    registeringSessionIds: new Set(),
    statusTracker: new ThreadStatusTracker(),
  }

  const LOG_SYNC_POLL_INTERVAL_MS = 1000

  const logSyncDependencies: LogSyncDependencies = {
    db: database,
    getThread: async (threadId) => {
      const channel = await client.channels.fetch(threadId).catch(() => null)
      if (
        !channel ||
        !('send' in channel) ||
        !('sendTyping' in channel) ||
        !('setName' in channel)
      ) {
        return undefined
      }
      return {
        send: (input: SendInput) =>
          channel.send({
            content: input.content,
            files: input.files?.map((file) => ({
              attachment: toAttachmentData(file.data),
              name: file.name,
            })),
            // Synced content originates from the JSONL log (assistant text,
            // tool output) rather than the operator, so mentions embedded in
            // it must never trigger real Discord notifications.
            allowedMentions: { parse: [] },
          }),
        sendTyping: () => channel.sendTyping(),
        setName: (name: string) => channel.setName(name),
      }
    },
    pollIntervalMs: LOG_SYNC_POLL_INTERVAL_MS,
  }

  let isLogSyncCycleInProgress = false
  setInterval(() => {
    if (isLogSyncCycleInProgress) return
    isLogSyncCycleInProgress = true
    void runLogSyncCycle(logSyncDependencies)
      .catch((error: unknown) => {
        console.error('Log sync cycle failed:', error)
      })
      .finally(() => {
        isLogSyncCycleInProgress = false
      })
  }, LOG_SYNC_POLL_INTERVAL_MS)

  // Guards against overlapping cycles: if a cycle is still running when the
  // next tick fires (e.g. a slow Discord API call), the next tick is
  // skipped rather than started concurrently. Panes within a single cycle
  // are now processed in parallel (see runDetectionCycle), so
  // `registeringSessionIds` is the guard against duplicate Discord threads
  // for the same sessionId; this outer flag only prevents two separate
  // cycles from overlapping.
  let isCycleInProgress = false
  setInterval(() => {
    if (isCycleInProgress) return
    isCycleInProgress = true
    void runDetectionCycle(dependencies, config)
      .catch((error: unknown) => {
        console.error('Detection cycle failed:', error)
      })
      .finally(() => {
        isCycleInProgress = false
      })
  }, config.tmux.pollIntervalMs)

  // Crash recovery: rows left in "sending" from a previous run have
  // unknown delivery outcome, so they are resolved to "failed" rather than
  // silently retried (see resetStaleSendingInputs's doc comment).
  resetStaleSendingInputs(database)
  // Delivery is otherwise only triggered on message arrival; sweep any
  // backlog left over from before this restart.
  for (const sessionId of findSessionIdsWithPendingInput(database)) {
    triggerInputDelivery(inputDeliveryDependencies, sessionId)
  }
}

// `node` runs as PID 1 in the Docker image, and PID 1 ignores SIGTERM/SIGINT
// unless a handler is registered, which would make `docker stop` wait for the
// 10 s timeout and then SIGKILL the process. Close the database and exit.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    database.close()
    process.exit(0)
  })
}

void main().catch((error: unknown) => {
  console.error('Fatal error while starting the orchestrator:', error)
  // eslint-disable-next-line unicorn/no-process-exit
  process.exit(1)
})
