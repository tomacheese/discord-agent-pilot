import type { ForumChannel, ThreadChannel } from 'discord.js'
import type { ParentChannel } from './parent-channel.js'

/** ParentChannel implementation backed by a Discord forum channel. */
export class ForumParentChannel implements ParentChannel {
  constructor(private readonly channel: ForumChannel) {}

  async createSessionThread(title: string): Promise<ThreadChannel> {
    return this.channel.threads.create({
      name: title,
      message: { content: `Session thread: ${title}` },
    })
  }

  async archiveThread(threadId: string): Promise<void> {
    const thread = await this.channel.threads.fetch(threadId)
    if (!thread) return
    await thread.setArchived(true)
  }

  async unarchiveThread(threadId: string): Promise<void> {
    const thread = await this.channel.threads.fetch(threadId)
    if (!thread) return
    await thread.setArchived(false)
  }

  /**
   * Edits the thread's starter message to `content`. No-op if the thread or
   * its starter message can no longer be found.
   */
  async updateThreadStatus(threadId: string, content: string): Promise<void> {
    const thread = await this.channel.threads.fetch(threadId)
    if (!thread) return
    const starterMessage = await thread.fetchStarterMessage()
    if (!starterMessage) return
    await starterMessage.edit(content)
  }
}
