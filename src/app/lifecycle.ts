import { Events, type Interaction } from 'discord.js';
import type { DiscordGatewayImpl } from '../platform/discord/discord-gateway.js';
import type { Result } from '../shared/types.js';

export interface QuestionRequest {
  messageId: string;
  replyToId: string;
  attachmentIds: string[];
  question: string;
  generation: number;
  progress: (fact: string) => Promise<void>;
}

export interface QuestionAnswer {
  body: string;
  claims?: { text: string; source?: string; contrary?: boolean }[];
}

export type QuestionProcessor = (request: QuestionRequest) => Promise<QuestionAnswer>;

export interface QuestionPacket {
  channelId: string;
  messageId: string;
  content: string;
  kind: 'progress' | 'answer' | 'stopped' | 'complete';
  allowedMentions: {
    parse: string[];
    repliedUser: boolean;
    users?: string[];
    roles?: string[];
  };
}

export interface QuestionSource {
  id: string;
  url: string;
  kind: 'original' | 'practice';
  body?: string;
  snippet?: string;
}

export interface QuestionRuntimeConfig {
  channelIds: string[];
  now: () => number;
  classify: (text: string) => Promise<'explain' | 'research'>;
  explain: QuestionProcessor;
  research: QuestionProcessor;
  sources: () => Promise<QuestionSource[]>;
  send: (packet: QuestionPacket) => Promise<void>;
}

export interface Runtime {
  gateway: Pick<DiscordGatewayImpl, 'login' | 'isReady' | 'getClient' | 'stop'>;
  applicationId: string;
  guildId: string;
  handle: (interaction: Interaction) => Promise<void>;
  tick: () => Promise<Result<string, string>>;
  close: () => void;
  /** Optional Phase 2 Q&A runtime seam (unimplemented in minimal stub). */
  questions?: QuestionRuntimeConfig;
}

export async function start(runtime: Runtime) {
  const { gateway } = runtime;
  const client = gateway.getClient();
  const jobs = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  let ticking = false;
  function track(task: () => Promise<void>) {
    if (stopping) return;
    const job = Promise.resolve().then(task).catch(() => console.error('Ops task failed'));
    jobs.add(job);
    void job.then(() => jobs.delete(job));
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
      } finally { ticking = false; }
    });
  }
  function stop() {
    return stopping ??= (async () => {
      clearInterval(timer);
      client.off(Events.InteractionCreate, receive);
      await Promise.allSettled(jobs);
      try { await gateway.stop(); } finally { runtime.close(); }
    })();
  }
  try {
    if (!(await gateway.login()).ok) throw new Error('Discord login failed');
    if (!gateway.isReady()) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => { clearTimeout(deadline); resolve(); };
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
    timer = setInterval(pulse, 60_000);
    pulse();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
