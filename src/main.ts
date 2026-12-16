import { pathToFileURL } from 'node:url';
import { loadConfig } from './app/config.js';
import { createContainer } from './app/container.js';
import { loadEnvFile, parseEnvArg, redactSecrets } from './app/env.js';
import { start } from './app/lifecycle.js';
import { formatPhase2InvalidReason, loadPhase2SettingsFromEnv } from './app/phase2-settings.js';
import { DiscordGatewayImpl } from './platform/discord/discord-gateway.js';
import { createHandler, publicationAdapter } from './platform/discord/ops-interaction-handler.js';

export async function main() {
  const config = loadConfig();
  const { token, applicationId, schedule, testChannelId } = config;
  const guildId = schedule.guildId;
  const phase2Check = loadPhase2SettingsFromEnv(process.env, guildId);
  if (phase2Check.status === 'invalid') {
    console.warn(`[Ops] ${formatPhase2InvalidReason(phase2Check.fields)}`);
  } else if (phase2Check.status === 'ready') {
    console.warn(
      '[Ops] Phase 2 設定を検出しましたが、src/main.ts は Phase 1 運営コア単体エントリです。Phase 2 統合起動には "pnpm dev:phase2" または "pnpm start:phase2" を使用してください。',
    );
  }
  const gateway = new DiscordGatewayImpl({ token, applicationId, guildId });
  const services = createContainer(config, publicationAdapter(gateway));
  const stop = await start({ gateway, applicationId, guildId,
    handle: createHandler(schedule, gateway, services, testChannelId),
    tick: () => services.publication.tick(), close: services.close });
  console.log(
    `[Ops] Ready: guild=${guildId} app=${applicationId} db=${config.dbPath}` +
    ` testChannel=${testChannelId ?? 'disabled'} (press Ctrl+C to stop)`,
  );
  function shutdown(signal: string) {
    console.log(`[Ops] Received ${signal}; shutting down gracefully...`);
    void stop()
      .then(() => { console.log('[Ops] Shutdown complete.'); })
      .catch(() => { process.exitCode = 1; });
  }
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return stop;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envPath = parseEnvArg(process.argv.slice(2));
  const loaded = loadEnvFile(envPath ? { envPath } : {});
  if (!loaded.ok) {
    console.error(`[Ops] ${loaded.error}`);
    process.exitCode = 1;
  } else {
    void main().catch((error: unknown) => {
      const raw = error instanceof Error ? error.message : String(error);
      const safe = redactSecrets(raw, [process.env.DISCORD_BOT_TOKEN, process.env.OPENROUTER_API_KEY]);
      console.error(`[Ops] Startup failed: ${safe}`);
      console.error('[Ops] Run "pnpm discord:doctor" to inspect configuration and Discord setup.');
      process.exitCode = 1;
    });
  }
}
