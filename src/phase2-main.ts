import { pathToFileURL } from 'node:url';
import { loadConfig } from './app/config.js';
import { loadEnvFile, parseEnvArg, redactSecrets } from './app/env.js';
import { start } from './app/lifecycle.js';
import { createPhase2Runtime } from './app/phase2-runtime.js';

export async function mainPhase2() {
  const config = loadConfig();
  const composed = createPhase2Runtime({ config });
  const stop = await start(composed.runtime);
  const modeLabel = composed.phase2Enabled ? 'Phase2' : 'Phase1-compat';
  console.log(
    `[${modeLabel}] Ready: guild=${config.schedule.guildId} app=${config.applicationId} db=${config.dbPath}` +
      ` testChannel=${config.testChannelId ?? 'disabled'} (press Ctrl+C to stop)`,
  );
  function shutdown(signal: string) {
    console.log(`[${modeLabel}] Received ${signal}; shutting down gracefully...`);
    void stop()
      .then(() => {
        console.log(`[${modeLabel}] Shutdown complete.`);
      })
      .catch(() => {
        process.exitCode = 1;
      });
  }
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  return stop;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const envPath = parseEnvArg(process.argv.slice(2));
  const loaded = loadEnvFile(envPath ? { envPath } : {});
  if (!loaded.ok) {
    console.error(`[Phase2] ${loaded.error}`);
    process.exitCode = 1;
  } else {
    void mainPhase2().catch((error: unknown) => {
      const raw = error instanceof Error ? error.message : String(error);
      const safe = redactSecrets(raw, [process.env.DISCORD_BOT_TOKEN, process.env.OPENROUTER_API_KEY]);
      console.error(`[Phase2] Startup failed: ${safe}`);
      console.error('[Phase2] Run "pnpm discord:doctor" to inspect configuration and Discord setup.');
      process.exitCode = 1;
    });
  }
}
