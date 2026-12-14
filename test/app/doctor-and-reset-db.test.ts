import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType } from 'discord.js';
import { loadEnvFile, parseEnvArg, redactSecret } from '../../src/app/env.js';
import { formatDoctorReport, runDoctor, type DiscordProbeClient } from '../../src/app/doctor.js';
import { resetTestDb } from '../../src/app/reset-test-db.js';
import { SqliteClient } from '../../src/platform/storage/sqlite-client.js';

const APP_ID = '111111111111111111';
const GUILD_ID = '222222222222222222';
const ANNOUNCE_ID = '222222222222222223';
const PANEL_ID = '222222222222222224';
const CATEGORY_ID = '222222222222222225';
const ROLE_ID = '222222222222222226';
const TEST_CH_ID = '222222222222222227';
const FAKE_TOKEN = 'super-secret-bot-token-DO_NOT_LEAK';

function validOpsConfig(templatePath: string) {
  return {
    guildId: GUILD_ID,
    announceChannelId: ANNOUNCE_ID,
    ltPanelChannelId: PANEL_ID,
    ticketCategoryId: CATEGORY_ID,
    operatorRoleIds: [ROLE_ID],
    timezone: 'Asia/Tokyo',
    announceWeekday: 1,
    announceTime: '18:00',
    eventTime: '21:00',
    firstEventDate: '2026-01-05',
    skipDates: [],
    maxSlotsPerMeetup: 3,
    embedTemplatePath: templatePath,
    vrcGroupUrl: 'https://vrc.group/VRCAI.0943',
    vrcCalendarFormUrl: 'https://vrceve.com/',
    meetupTitlePrefix: '[TEST] AI集会',
  };
}

function validTemplate() {
  return {
    title: '{{title}}｜{{event_date}} {{event_time}} JST',
    description: '{{note}}\n{{talks}}\n<#{{panel}}>\n{{group}}',
    color: 3447003,
  };
}

describe('env helper', () => {
  it('parses --env argument, loads dotenv without overwriting existing env, and redacts secrets', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vrc-env-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const envPath = join(dir, '.env.test');
    writeFileSync(envPath, 'DISCORD_GUILD_ID=999999999999999999\nBOT_DB_PATH=./.tmp/from-file.sqlite\n', 'utf8');

    assert.equal(parseEnvArg(['--dry-run', '--env', envPath]), envPath);
    assert.equal(parseEnvArg([`--env=${envPath}`]), envPath);
    assert.equal(parseEnvArg(['--dry-run']), undefined);

    const targetEnv: NodeJS.ProcessEnv = { DISCORD_GUILD_ID: GUILD_ID };
    const loaded = loadEnvFile({ envPath, env: targetEnv });
    assert.equal(loaded.ok, true);
    assert.equal(targetEnv.DISCORD_GUILD_ID, GUILD_ID);
    assert.equal(targetEnv.BOT_DB_PATH, './.tmp/from-file.sqlite');

    const missing = loadEnvFile({ envPath: join(dir, 'does-not-exist.env'), env: {} });
    assert.equal(missing.ok, false);

    assert.equal(redactSecret(`Failed with ${FAKE_TOKEN} inside`, FAKE_TOKEN), 'Failed with [REDACTED] inside');
  });
});

describe('discord doctor preflight', () => {
  it('passes offline checks with valid isolated config and never leaks token in formatted output', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vrc-doctor-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const templatePath = join(dir, 'template.json');
    const opsPath = join(dir, 'ops-config.test.json');
    const dbPath = join(dir, 'test-guild.sqlite');
    writeFileSync(templatePath, JSON.stringify(validTemplate()), 'utf8');
    writeFileSync(opsPath, JSON.stringify(validOpsConfig(templatePath)), 'utf8');

    const report = await runDoctor({
      env: {
        DISCORD_BOT_TOKEN: FAKE_TOKEN,
        DISCORD_APPLICATION_ID: APP_ID,
        DISCORD_GUILD_ID: GUILD_ID,
        BOT_DB_PATH: dbPath,
        BOT_OPS_CONFIG_PATH: opsPath,
        BOT_TEST_CHANNEL_ID: TEST_CH_ID,
      },
    });
    assert.equal(report.ok, true);
    assert.equal(report.errors.length, 0);
    assert.ok(report.inviteUrl?.includes(`guild_id=${GUILD_ID}`));
    assert.deepEqual(report.commandNames, ['ops', 'vrc-calendar-submit']);

    const rendered = formatDoctorReport(report);
    assert.doesNotMatch(rendered, /DO_NOT_LEAK/);
    assert.doesNotMatch(rendered, new RegExp(FAKE_TOKEN));
    assert.match(rendered, /Guilds/);
  });

  it('detects placeholder token, unsafe channel collision, and production-like db path warning', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vrc-doctor-bad-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const templatePath = join(dir, 'template.json');
    const opsPath = join(dir, 'ops-config.test.json');
    writeFileSync(templatePath, JSON.stringify(validTemplate()), 'utf8');
    writeFileSync(opsPath, JSON.stringify(validOpsConfig(templatePath)), 'utf8');

    const report = await runDoctor({
      env: {
        DISCORD_BOT_TOKEN: 'replace-me',
        DISCORD_APPLICATION_ID: APP_ID,
        DISCORD_GUILD_ID: GUILD_ID,
        BOT_DB_PATH: '/data/vrc-ai-bot/bot.sqlite',
        BOT_OPS_CONFIG_PATH: opsPath,
        BOT_TEST_CHANNEL_ID: ANNOUNCE_ID,
      },
    });
    assert.equal(report.ok, false);
    assert.ok(report.checks.some(c => c.id === 'env.token' && c.status === 'error'));
    assert.ok(report.checks.some(c => c.id === 'ops.config' && c.status === 'error'));
    assert.ok(report.checks.some(c => c.id === 'db.path' && c.status === 'warn'));
  });

  it('runs read-only Discord probe only when checkDiscord is true', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vrc-doctor-probe-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const templatePath = join(dir, 'template.json');
    const opsPath = join(dir, 'ops-config.test.json');
    writeFileSync(templatePath, JSON.stringify(validTemplate()), 'utf8');
    writeFileSync(opsPath, JSON.stringify(validOpsConfig(templatePath)), 'utf8');

    let probeCalls = 0;
    const probe: DiscordProbeClient = {
      getSelf: async () => {
        probeCalls++;
        return { id: APP_ID, username: 'TirapikoTest' };
      },
      getGuild: async () => {
        probeCalls++;
        return { id: GUILD_ID, name: 'VRC-AI-Test-Guild' };
      },
      getGuildChannels: async () => {
        probeCalls++;
        return [
          { id: ANNOUNCE_ID, name: 'announce', type: ChannelType.GuildText },
          { id: PANEL_ID, name: 'lt-panel', type: ChannelType.GuildText },
          { id: CATEGORY_ID, name: 'lt-tickets', type: ChannelType.GuildCategory },
          { id: TEST_CH_ID, name: 'bot-test', type: ChannelType.GuildText },
        ];
      },
      getGuildRoles: async () => {
        probeCalls++;
        return [{ id: ROLE_ID, name: 'OpsStaff' }];
      },
      getGuildCommands: async () => {
        probeCalls++;
        return [{ name: 'ops' }, { name: 'vrc-calendar-submit' }];
      },
    };

    const env = {
      DISCORD_BOT_TOKEN: FAKE_TOKEN,
      DISCORD_APPLICATION_ID: APP_ID,
      DISCORD_GUILD_ID: GUILD_ID,
      BOT_DB_PATH: join(dir, 'test.sqlite'),
      BOT_OPS_CONFIG_PATH: opsPath,
      BOT_TEST_CHANNEL_ID: TEST_CH_ID,
    };

    await runDoctor({ env, checkDiscord: false, probe });
    assert.equal(probeCalls, 0);

    const online = await runDoctor({ env, checkDiscord: true, probe });
    assert.equal(probeCalls, 5);
    assert.equal(online.ok, true);
    assert.ok(online.checks.some(c => c.id === 'discord.guild' && c.detail.includes('VRC-AI-Test-Guild')));
    assert.ok(online.checks.some(c => c.id === 'discord.commands' && c.status === 'ok'));
  });
});

describe('resetTestDb', () => {
  it('defaults to dry-run, resets sqlite+wal+shm and re-applies migrations on confirm, and refuses production paths', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'vrc-reset-db-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'test-guild.sqlite');

    const seed = new SqliteClient({ path: dbPath });
    assert.equal(seed.applyMigrations().ok, true);
    seed.prepare(
      `INSERT INTO meetup_occurrences (event_date, meetup_number, title_override, note_override, is_skipped, updated_at)
       VALUES ('2026-01-05', 1, 'DirtyTest', '', 0, '2026-01-01T00:00:00.000Z')`,
    ).run();
    seed.close();

    const dry = resetTestDb({ env: { BOT_DB_PATH: dbPath }, confirm: false });
    assert.equal(dry.ok, true);
    if (dry.ok) {
      assert.equal(dry.value.deletedFiles.length, 0);
      assert.equal(dry.value.reinitialized, false);
    }
    assert.equal(existsSync(dbPath), true);

    const exec = resetTestDb({ env: { BOT_DB_PATH: dbPath }, confirm: true });
    assert.equal(exec.ok, true);
    if (exec.ok) {
      assert.ok(exec.value.deletedFiles.includes(dbPath));
      assert.equal(exec.value.reinitialized, true);
    }

    const verify = new SqliteClient({ path: dbPath });
    const count = verify.prepare('SELECT COUNT(*) as c FROM meetup_occurrences').get() as { c: number };
    assert.equal(count.c, 0);
    verify.close();

    const prodGuard = resetTestDb({ env: { BOT_DB_PATH: '/data/vrc-ai-bot/bot.sqlite' }, confirm: true });
    assert.equal(prodGuard.ok, false);
    if (!prodGuard.ok) {
      assert.match(prodGuard.error, /production|non-local/i);
    }
    assert.equal(resetTestDb({ env: { BOT_DB_PATH: './prod.sqlite' }, confirm: true }).ok, false);
    assert.equal(resetTestDb({ env: { BOT_DB_PATH: './data/bot.sqlite' }, confirm: true }).ok, false);
  });
});
