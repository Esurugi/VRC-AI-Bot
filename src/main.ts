import { pathToFileURL } from 'node:url';
import { loadConfig } from './app/config.js';
import { createContainer } from './app/container.js';
import { start } from './app/lifecycle.js';
import { DiscordGatewayImpl } from './platform/discord/discord-gateway.js';
import { createHandler, publicationAdapter } from './platform/discord/ops-interaction-handler.js';

export async function main() {
  const config = loadConfig();
  const { token, applicationId, schedule, testChannelId } = config;
  const guildId = schedule.guildId;
  const gateway = new DiscordGatewayImpl({ token, applicationId, guildId });
  const services = createContainer(config, publicationAdapter(gateway));
  const stop = await start({ gateway, applicationId, guildId,
    handle: createHandler(schedule, gateway, services, testChannelId),
    tick: () => services.publication.tick(), close: services.close });
  function shutdown() {
    void stop().catch(() => { process.exitCode = 1; });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  return stop;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => {
    console.error('Ops startup failed; check configuration, migrations and Discord access');
    process.exitCode = 1;
  });
}
