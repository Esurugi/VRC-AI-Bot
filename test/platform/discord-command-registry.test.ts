import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Routes, PermissionFlagsBits } from 'discord.js';
import {
  REQUIRED_BOT_PERMISSIONS_BITFIELD,
  REQUIRED_GATEWAY_INTENTS,
  buildInviteUrl,
} from '../../src/platform/discord/bot-permissions.js';
import {
  buildGuildCommandManifest,
  resolveCommandRegistrationTarget,
  syncGuildCommands,
  type CommandRestClient,
} from '../../src/platform/discord/command-registry.js';

const APP_ID = '111111111111111111';
const GUILD_ID = '222222222222222222';
const OTHER_GUILD_ID = '333333333333333333';
const FAKE_TOKEN = 'fake.discord.token.SECRET_CANARY_VALUE';

describe('bot-permissions and invite URL', () => {
  it('includes archive thread permissions and requires only Guilds intent', () => {
    assert.deepEqual([...REQUIRED_GATEWAY_INTENTS], ['Guilds']);
    for (const bit of [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.SendMessagesInThreads,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.CreatePrivateThreads,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.EmbedLinks,
      PermissionFlagsBits.AttachFiles,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.MentionEveryone,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageRoles,
    ]) {
      assert.notEqual(REQUIRED_BOT_PERMISSIONS_BITFIELD & bit, 0n);
    }
    assert.equal(REQUIRED_BOT_PERMISSIONS_BITFIELD & PermissionFlagsBits.Administrator, 0n);
  });

  it('builds guild-pinned invite URL and rejects invalid snowflakes', () => {
    const pinned = buildInviteUrl(APP_ID, GUILD_ID);
    assert.equal(pinned.ok, true);
    if (pinned.ok) {
      assert.match(pinned.value, new RegExp(`client_id=${APP_ID}`));
      assert.match(pinned.value, new RegExp(`guild_id=${GUILD_ID}`));
      assert.match(pinned.value, /disable_guild_select=true/);
      assert.match(pinned.value, /scope=bot%20applications\.commands/);
    }
    assert.equal(buildInviteUrl('replace-me').ok, false);
    assert.equal(buildInviteUrl(APP_ID, 'not-a-snowflake').ok, false);
  });
});

describe('guild-scoped command-registry', () => {
  it('exports open and ops manifest with Japanese descriptions', () => {
    const manifest = buildGuildCommandManifest();
    assert.deepEqual(
      manifest.map(c => c.name),
      ['open', 'ops'],
    );
    for (const cmd of manifest) {
      assert.match(cmd.description, /[ぁ-んァ-ヶ一-龠]/);
      assert.equal((cmd.options ?? []).length, 0);
    }
  });

  it('rejects missing guild ID, placeholder token, and guild mismatch against ops-config', () => {
    const missingGuild = resolveCommandRegistrationTarget({
      DISCORD_BOT_TOKEN: FAKE_TOKEN,
      DISCORD_APPLICATION_ID: APP_ID,
    });
    assert.equal(missingGuild.ok, false);

    const placeholderToken = resolveCommandRegistrationTarget({
      DISCORD_BOT_TOKEN: 'replace-me',
      DISCORD_APPLICATION_ID: APP_ID,
      DISCORD_GUILD_ID: GUILD_ID,
    });
    assert.equal(placeholderToken.ok, false);

    const missingOpsConfig = resolveCommandRegistrationTarget({
      DISCORD_BOT_TOKEN: FAKE_TOKEN,
      DISCORD_APPLICATION_ID: APP_ID,
      DISCORD_GUILD_ID: GUILD_ID,
    });
    assert.equal(missingOpsConfig.ok, false);
    if (!missingOpsConfig.ok) {
      assert.match(missingOpsConfig.error, /BOT_OPS_CONFIG_PATH/i);
    }

    const mismatch = resolveCommandRegistrationTarget(
      {
        DISCORD_BOT_TOKEN: FAKE_TOKEN,
        DISCORD_APPLICATION_ID: APP_ID,
        DISCORD_GUILD_ID: GUILD_ID,
        BOT_OPS_CONFIG_PATH: 'ops-config.test.json',
      },
      () => JSON.stringify({ guildId: OTHER_GUILD_ID }),
    );
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) {
      assert.match(mismatch.error, /guildId mismatch/i);
    }
  });

  it('supports dry-run without calling Discord REST', async () => {
    let called = 0;
    const rest: CommandRestClient = {
      put: async () => {
        called++;
        return [];
      },
    };
    const res = await syncGuildCommands({
      mode: 'register',
      dryRun: true,
      env: {
        DISCORD_BOT_TOKEN: FAKE_TOKEN,
        DISCORD_APPLICATION_ID: APP_ID,
        DISCORD_GUILD_ID: GUILD_ID,
        BOT_OPS_CONFIG_PATH: 'ops-config.test.json',
      },
      readText: () => JSON.stringify({ guildId: GUILD_ID }),
      rest,
    });
    assert.equal(res.ok, true);
    assert.equal(called, 0);
    if (res.ok) {
      assert.equal(res.value.dryRun, true);
      assert.equal(res.value.route, Routes.applicationGuildCommands(APP_ID, GUILD_ID));
      assert.deepEqual(res.value.commandNames, ['open', 'ops']);
    }
  });

  it('registers and clears commands strictly on the guild route and redacts token on errors', async () => {
    const calls: Array<{ route: string; body: unknown }> = [];
    const rest: CommandRestClient = {
      put: async (route, options) => {
        calls.push({ route, body: options.body });
        return options.body;
      },
    };
    const env = {
      DISCORD_BOT_TOKEN: FAKE_TOKEN,
      DISCORD_APPLICATION_ID: APP_ID,
      DISCORD_GUILD_ID: GUILD_ID,
      BOT_OPS_CONFIG_PATH: 'ops-config.test.json',
    };
    const readText = () => JSON.stringify({ guildId: GUILD_ID });

    const reg = await syncGuildCommands({ mode: 'register', env, rest, readText });
    assert.equal(reg.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.route, Routes.applicationGuildCommands(APP_ID, GUILD_ID));
    assert.equal(Array.isArray(calls[0]?.body) && calls[0].body.length, 2);

    const clr = await syncGuildCommands({ mode: 'clear', env, rest, readText });
    assert.equal(clr.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.route, Routes.applicationGuildCommands(APP_ID, GUILD_ID));
    assert.deepEqual(calls[1]?.body, []);

    const failingRest: CommandRestClient = {
      put: async () => {
        throw new Error(`HTTP 401 with ${FAKE_TOKEN}`);
      },
    };
    const fail = await syncGuildCommands({ mode: 'register', env, rest: failingRest, readText });
    assert.equal(fail.ok, false);
    if (!fail.ok) {
      assert.doesNotMatch(fail.error, /SECRET_CANARY_VALUE/);
      assert.match(fail.error, /\[REDACTED\]/);
    }
  });
});
