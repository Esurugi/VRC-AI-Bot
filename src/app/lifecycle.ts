import { Events, type Interaction, type Message, type PartialMessage } from 'discord.js';
import type { DiscordGatewayImpl } from '../platform/discord/discord-gateway.js';
import type { Result } from '../shared/types.js';

export interface ChatSearchLifecycleController {
  message(m: Message): Promise<void>;
  messageUpdate(oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage): Promise<void>;
  messageDelete(msg: Message | PartialMessage): Promise<void>;
  messageBulkDelete(ids: readonly string[]): void;
  channelVisibilityChanged(guildId: string, channelId: string): void;
  channelDeleted(guildId: string, channelId: string): void;
  guildRolesChanged(guildId: string): void;
  close(): void;
}

export interface Runtime {
  gateway: Pick<DiscordGatewayImpl, 'login' | 'isReady' | 'getClient' | 'stop'>;
  applicationId: string;
  guildId: string;
  handle: (interaction: Interaction) => Promise<void>;
  tick: () => Promise<Result<string, string>>;
  close: () => void;
  /** Optional Phase 2 v2 chat search lifecycle controller (injected only by phase2-runtime; omitted in Phase 1). */
  chatSearchController?: ChatSearchLifecycleController;
}

export async function start(runtime: Runtime) {
  const chatSearch = runtime.chatSearchController;
  const { gateway } = runtime;
  const client = gateway.getClient();
  const jobs = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  let ticking = false;

  function track(task: () => Promise<void>) {
    if (stopping) return;
    // Capture the visibility and version at receipt, before an immediately following
    // permission/update event can change the cached view of the message.
    const job = (async () => task())().catch(() => console.error('Ops task failed'));
    jobs.add(job);
    void job.then(() => jobs.delete(job));
  }

  function message(input: Message) {
    if (chatSearch) track(() => chatSearch.message(input));
  }

  function messageUpdate(oldMsg: Message | PartialMessage, newMsg: Message | PartialMessage) {
    if (chatSearch) track(() => chatSearch.messageUpdate(oldMsg, newMsg));
  }

  function messageDelete(msg: Message | PartialMessage) {
    if (chatSearch) track(() => chatSearch.messageDelete(msg));
  }

  function messageBulkDelete(messages: ReadonlyMap<string, unknown>) {
    if (chatSearch) chatSearch.messageBulkDelete([...messages.keys()]);
  }

  function channelUpdate(_oldCh: unknown, newCh: { id?: string; guildId?: string | null } | null | undefined) {
    if (chatSearch && newCh?.id && String(newCh.guildId ?? '') === runtime.guildId) {
      chatSearch.channelVisibilityChanged(runtime.guildId, newCh.id);
    }
  }

  function channelDelete(ch: { id?: string; guildId?: string | null } | null | undefined) {
    if (chatSearch && ch?.id && String(ch.guildId ?? '') === runtime.guildId) {
      chatSearch.channelDeleted(runtime.guildId, ch.id);
    }
  }

  function roleUpdate(_oldRole: unknown, newRole: { guild?: { id?: string } } | null | undefined) {
    if (chatSearch && newRole?.guild?.id === runtime.guildId) {
      chatSearch.guildRolesChanged(runtime.guildId);
    }
  }

  function receive(input: Interaction) {
    track(() => runtime.handle(input));
  }

  function pulse() {
    if (ticking || !gateway.isReady()) return;
    ticking = true;
    track(async () => {
      try {
        if (!(await runtime.tick()).ok) console.warn('Weekly check failed; inspect delivery status');
      } finally {
        ticking = false;
      }
    });
  }

  function stop() {
    return (stopping ??= (async () => {
      clearInterval(timer);
      client.off(Events.InteractionCreate, receive);
      if (chatSearch) {
        client.off(Events.MessageCreate, message);
        client.off(Events.MessageUpdate, messageUpdate);
        client.off(Events.MessageDelete, messageDelete);
        client.off(Events.MessageBulkDelete, messageBulkDelete);
        client.off(Events.ChannelUpdate, channelUpdate);
        client.off(Events.ThreadUpdate, channelUpdate);
        client.off(Events.ChannelDelete, channelDelete);
        client.off(Events.ThreadDelete, channelDelete);
        client.off(Events.GuildRoleUpdate, roleUpdate);
        chatSearch.close();
      }
      await Promise.allSettled(jobs);
      try {
        await gateway.stop();
      } finally {
        runtime.close();
      }
    })());
  }

  try {
    const loginRes = await gateway.login();
    if (!loginRes.ok) throw new Error(loginRes.error);
    if (!gateway.isReady()) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => {
          clearTimeout(deadline);
          resolve();
        };
        const deadline = setTimeout(() => {
          client.off(Events.ClientReady, ready);
          reject(new Error('Discord readiness timeout'));
        }, 30_000);
        client.once(Events.ClientReady, ready);
      });
    }
    if (!gateway.isReady() || client.user?.id !== runtime.applicationId) {
      throw new Error('Discord applicationId mismatch with authenticated bot user');
    }
    if (!client.guilds.cache.has(runtime.guildId)) {
      throw new Error(`Bot is not a member of configured guild ${runtime.guildId}`);
    }
    client.on(Events.InteractionCreate, receive);
    if (chatSearch) {
      client.on(Events.MessageCreate, message);
      client.on(Events.MessageUpdate, messageUpdate);
      client.on(Events.MessageDelete, messageDelete);
      client.on(Events.MessageBulkDelete, messageBulkDelete);
      client.on(Events.ChannelUpdate, channelUpdate);
      client.on(Events.ThreadUpdate, channelUpdate);
      client.on(Events.ChannelDelete, channelDelete);
      client.on(Events.ThreadDelete, channelDelete);
      client.on(Events.GuildRoleUpdate, roleUpdate);
    }
    timer = setInterval(pulse, 60_000);
    pulse();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
