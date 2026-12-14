import { Events, type Interaction, type Message } from 'discord.js';
import type { DiscordGatewayImpl } from '../platform/discord/discord-gateway.js';
import { WORKFLOW_SWITCH_COMMAND_NAME } from '../platform/discord/ops-commands.js';
import type { Result } from '../shared/types.js';
import {
  createQuestions,
  type QuestionAnswer,
  type QuestionPacket,
  type QuestionProcessor,
  type QuestionRequest,
  type QuestionRuntimeConfig,
  type QuestionSource,
} from './phase2-questions.js';

export type {
  QuestionAnswer,
  QuestionPacket,
  QuestionProcessor,
  QuestionRequest,
  QuestionRuntimeConfig,
  QuestionSource,
};

export interface Runtime {
  gateway: Pick<DiscordGatewayImpl, 'login' | 'isReady' | 'getClient' | 'stop'>;
  applicationId: string;
  guildId: string;
  handle: (interaction: Interaction) => Promise<void>;
  tick: () => Promise<Result<string, string>>;
  close: () => void;
  /** Optional Phase 2 Q&A runtime configuration (omitted in Phase 1 default mode). */
  questions?: QuestionRuntimeConfig;
}

export async function start(runtime: Runtime) {
  const questions = runtime.questions
    ? createQuestions(runtime.questions, runtime.guildId, runtime.applicationId)
    : undefined;
  function message(input: Message) {
    if (questions) track(() => questions.message(input));
  }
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
    if (questions && input.isChatInputCommand() && input.commandName === WORKFLOW_SWITCH_COMMAND_NAME) {
      track(() => questions.change(input));
      return;
    }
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
      if (questions) {
        client.off(Events.MessageCreate, message);
        questions.close();
      }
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
    if (questions) client.on(Events.MessageCreate, message);
    timer = setInterval(pulse, 60_000);
    pulse();
    return stop;
  } catch (error) {
    await stop();
    throw error;
  }
}
