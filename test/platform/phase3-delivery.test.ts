import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ChannelType, type MessageCreateOptions } from 'discord.js';
import {
  formatDoctorReport,
  runDoctor,
  type DoctorReport,
} from '../../src/app/doctor.js';
import { DiscordGatewayImpl } from '../../src/platform/discord/discord-gateway.js';
import type { ChannelId, GuildId } from '../../src/shared/types.js';

/*
# language: ja
機能: Phase 3 の配信直前の安全性と事前診断
  ルール: 返信先を失った投稿は通常投稿へ格下げせず、通知を抑える (VRC.01.04-01)
    シナリオ: 返信先が送信時に削除されている
      前提 ローカルの偽チャンネルに元の発言がある
      もし 元の発言が送信前に削除された後で sendSafeChannelMessage に返信先を指定する
      ならば 結果は失敗となり、返信の紐付けを失った通常投稿は 1 件も届かない
    シナリオ: 返信先が残っている
      前提 ローカルの偽チャンネルに元の発言がある
      もし sendSafeChannelMessage に返信先とメンションを含む本文を渡す
      ならば 元の発言へ紐付いた投稿が届き、メンション通知は抑えられる
    シナリオ: 返信を伴わない安全投稿
      前提 ローカルの偽チャンネルが空である
      もし sendSafeChannelMessage にメンションを含む本文だけを渡す
      ならば 通常投稿が届き、メンション通知は抑えられる

  ルール: Doctor は雑談の送信抑止と実配信の可能性を日本語で区別する (VRC.07.04-01)
    シナリオ: 合成設定 shadowOnly=true で事前点検する
      前提 既存の合成設定例を読み込み、guildId と shadowOnly だけ上書きした設定がある
      もし runDoctor と formatDoctorReport を実行する
      ならば 雑談のみ送信抑止であり、運営の実投稿と外部照会は別だと日本語で分かり、実配信成功とは受け取れない
    シナリオ: 合成設定 shadowOnly=false で事前点検する
      前提 既存の合成設定例を読み込み、guildId と shadowOnly だけ上書きした設定がある
      もし runDoctor と formatDoctorReport を実行する
      ならば 雑談が実配信され得る状態だと日本語で分かり、それでも実配信成功の確認ではないと分かる
    シナリオ: shadowOnly の値によらず既存の報告契約を保つ
      前提 shadowOnly=true または false の合成設定がある
      もし runDoctor と formatDoctorReport を実行する
      ならば 従来のチェック項目・レポート形式・秘密値の秘匿が維持される
*/

const APP_ID = '111111111111111111';
const GATEWAY_GUILD_ID = '333333333333333333' as GuildId;
const GATEWAY_CHANNEL_ID = '333333333333333334' as ChannelId;
const ORIGINAL_MESSAGE_ID = '333333333333333335';
const MENTIONED_USER_ID = '333333333333333336';
const GATEWAY_FAKE_TOKEN = 'phase3-gateway-CANARY_DO_NOT_LEAK';

interface DeliveredMessage {
  readonly allowedMentions: MessageCreateOptions['allowedMentions'];
  readonly linkedReply: string | null;
}

interface FakeChannel {
  readonly channel: {
    id: ChannelId;
    guildId: GuildId;
    type: ChannelType;
    send(payload: string | MessageCreateOptions): Promise<{ id: string }>;
  };
  readonly delivered: DeliveredMessage[];
  removeMessage(messageId: string): void;
}

function createFakeChannel(existingMessageIds: readonly string[]): FakeChannel {
  const existing = new Set(existingMessageIds);
  const delivered: DeliveredMessage[] = [];

  const channel: FakeChannel['channel'] = {
    id: GATEWAY_CHANNEL_ID,
    guildId: GATEWAY_GUILD_ID,
    type: ChannelType.GuildText,
    async send(payload: string | MessageCreateOptions) {
      const options = typeof payload === 'string' ? { content: payload } : payload;
      let linkedReply: string | null = null;
      const reply = options.reply;
      if (typeof reply === 'object' && reply !== null) {
        const reference = reply.messageReference;
        const targetId =
          typeof reference === 'string'
            ? reference
            : reference && typeof reference === 'object' && 'id' in reference && typeof reference.id === 'string'
              ? reference.id
              : null;
        if (targetId && existing.has(targetId)) {
          linkedReply = targetId;
        } else if (reply.failIfNotExists ?? true) {
          // Discord.js の既定値は true。false のとき Discord API は返信紐付けを落とした通常投稿を配信する。
          throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        }
      }
      delivered.push({ allowedMentions: options.allowedMentions, linkedReply });
      return { id: `fake-sent-${delivered.length}` };
    },
  };

  return {
    channel,
    delivered,
    removeMessage: (messageId: string) => {
      existing.delete(messageId);
    },
  };
}

async function withFakeGateway(
  existingMessageIds: readonly string[],
  run: (gateway: DiscordGatewayImpl, fake: FakeChannel) => Promise<void>,
): Promise<void> {
  const gateway = new DiscordGatewayImpl({
    token: GATEWAY_FAKE_TOKEN,
    applicationId: APP_ID,
    guildId: GATEWAY_GUILD_ID,
  });
  const fake = createFakeChannel(existingMessageIds);
  gateway.getClient().channels.cache.set(GATEWAY_CHANNEL_ID, fake.channel as never);
  try {
    await run(gateway, fake);
  } finally {
    await gateway.stop();
  }
}

function assertNoMentionNotification(delivered: DeliveredMessage | undefined, linkedReply: string | null): void {
  assert.ok(delivered);
  assert.equal(delivered.linkedReply, linkedReply);
  assert.deepEqual(delivered.allowedMentions?.parse, []);
  assert.equal(delivered.allowedMentions?.repliedUser, false);
  assert.deepEqual(delivered.allowedMentions?.users, []);
  assert.deepEqual(delivered.allowedMentions?.roles, []);
}

test('O1 VRC.01.04-01 返信先が送信時に消えていたら通常投稿へ格下げせず、届かず失敗を返す', async () => {
  await withFakeGateway([ORIGINAL_MESSAGE_ID], async (gateway, fake) => {
    fake.removeMessage(ORIGINAL_MESSAGE_ID);

    const result = await gateway.sendSafeChannelMessage(
      GATEWAY_CHANNEL_ID,
      '元の発言への返信です',
      undefined,
      ORIGINAL_MESSAGE_ID,
    );

    assert.equal(result.ok, false, '返信先を失った送信は成功扱いにしてはいけない');
    assert.equal(fake.delivered.length, 0, '返信の紐付けを失った通常投稿がチャンネルへ届いてはいけない');
    if (!result.ok) {
      assert.match(result.error, /Unknown Message|Failed to send message/);
      assert.doesNotMatch(result.error, /DO_NOT_LEAK/);
    }
  });
});

test('O1 VRC.01.04-01 返信先が残っているときは元の発言へ紐付け、通知を抑えて届ける', async () => {
  await withFakeGateway([ORIGINAL_MESSAGE_ID], async (gateway, fake) => {
    const result = await gateway.sendSafeChannelMessage(
      GATEWAY_CHANNEL_ID,
      `<@${MENTIONED_USER_ID}> の続きです`,
      undefined,
      ORIGINAL_MESSAGE_ID,
    );

    assert.equal(result.ok, true);
    assert.equal(fake.delivered.length, 1);
    assertNoMentionNotification(fake.delivered[0], ORIGINAL_MESSAGE_ID);
  });
});

test('O1 VRC.01.04-01 返信を伴わない安全投稿でもメンション通知を抑える', async () => {
  await withFakeGateway([], async (gateway, fake) => {
    const result = await gateway.sendSafeChannelMessage(
      GATEWAY_CHANNEL_ID,
      `<@${MENTIONED_USER_ID}> こんにちは @everyone`,
    );

    assert.equal(result.ok, true);
    assert.equal(fake.delivered.length, 1);
    assertNoMentionNotification(fake.delivered[0], null);
  });
});

const DOCTOR_GUILD_ID = '444444444444444444';
const TEST_CHANNEL_ID = '100000000000000006';
const OPS_CONFIG_PATH = resolve('config/ops-config.test.example.json');
const PHASE2_CONFIG_PATH = resolve('config/phase2-config.example.json');
const DOCTOR_FAKE_TOKEN = 'phase3-doctor-token-CANARY_DO_NOT_LEAK';
const OPENROUTER_API_KEY = 'or-phase3-canary-key-DO_NOT_LEAK';
const JEV_API_KEY = 'jev-phase3-canary-key-DO_NOT_LEAK';
const DOCTOR_DB_PATH = join(tmpdir(), `vrc-phase3-doctor-${process.pid}-${Date.now()}.sqlite`);

const BASE_CHECK_IDS = [
  'env.token',
  'env.applicationId',
  'env.guildId',
  'db.path',
  'env.testChannelId',
  'llm.independence',
  'llm.apiKey',
  'llm.model',
  'phase2.config',
  'phase2.decision.jev',
  'phase2.search.rustxng',
  'ops.config',
  'ops.template',
] as const;

const DOCTOR_ENV: NodeJS.ProcessEnv = {
  DISCORD_BOT_TOKEN: DOCTOR_FAKE_TOKEN,
  DISCORD_APPLICATION_ID: APP_ID,
  DISCORD_GUILD_ID: DOCTOR_GUILD_ID,
  BOT_DB_PATH: DOCTOR_DB_PATH,
  BOT_OPS_CONFIG_PATH: OPS_CONFIG_PATH,
  BOT_TEST_CHANNEL_ID: TEST_CHANNEL_ID,
  BOT_PHASE2_CONFIG_PATH: PHASE2_CONFIG_PATH,
  OPENROUTER_API_KEY,
  OPENROUTER_FREE_MODEL: 'openrouter/free',
  TYPESAFE_API_KEY: JEV_API_KEY,
};

async function runDoctorWithShadowOnly(shadowOnly: boolean): Promise<DoctorReport> {
  const readJson = (path: string): unknown => {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (path === OPS_CONFIG_PATH) {
      return { ...raw, guildId: DOCTOR_GUILD_ID };
    }
    if (path === PHASE2_CONFIG_PATH) {
      return {
        ...raw,
        guildId: DOCTOR_GUILD_ID,
        chatSearch: { ...(raw.chatSearch as Record<string, unknown>), shadowOnly },
      };
    }
    return raw;
  };
  return runDoctor({ env: DOCTOR_ENV, readJson });
}

function findDeliveryCheck(report: DoctorReport): string {
  const check = report.checks.find((item) => item.id === 'phase2.chatSearch.delivery');
  assert.ok(check, 'phase2.chatSearch.delivery チェックが report.checks にあること');
  return check.detail;
}

function assertDeliveryReport(report: DoctorReport, deliveryDetail: string, rendered: string): void {
  assert.equal(report.ok, true);
  assert.equal(report.errors.length, 0);
  assert.match(deliveryDetail, /雑談/);
  assert.match(deliveryDetail, /運営/);
  assert.match(deliveryDetail, /(告知|実投稿|運営投稿)/);
  assert.match(deliveryDetail, /(外部照会|外部検索|検索)/);
  assert.match(deliveryDetail, /実配信/);
  assert.match(
    deliveryDetail,
    /(成功ではありません|成功を確認したものではありません|保証しません|確認したものではありません|確認しません)/,
  );
  assert.ok(rendered.includes(deliveryDetail), '整形レポートに配信状態の説明が表示されること');
  assert.match(rendered, /Result: READY/);
  assert.doesNotMatch(rendered, /DO_NOT_LEAK/);
}

test('O2 VRC.07.04-01 shadowOnly=true は雑談のみ送信抑止と示し、運営の実投稿や外部照会は別だと日本語で伝える', async () => {
  const report = await runDoctorWithShadowOnly(true);
  const detail = findDeliveryCheck(report);
  const rendered = formatDoctorReport(report);

  assertDeliveryReport(report, detail, rendered);
  assert.match(detail, /(送信抑止|送信を抑止|投稿を抑止|送信しません|送信しない)/);
  assert.doesNotMatch(detail, /(実配信され得る|投稿し得る|送信され得る)/);
});

test('O2 VRC.07.04-01 shadowOnly=false は雑談が実配信され得る状態と示し、実配信成功とは受け取らせない', async () => {
  const report = await runDoctorWithShadowOnly(false);
  const detail = findDeliveryCheck(report);
  const rendered = formatDoctorReport(report);

  assertDeliveryReport(report, detail, rendered);
  assert.match(detail, /(実配信され得る|投稿し得る|送信され得る)/);
  assert.doesNotMatch(detail, /(送信抑止|送信を抑止|投稿を抑止|送信しません|送信しない)/);
});

test('O2 VRC.07.04-01 shadowOnly の値によらず既存のチェック・レポート形式・秘密値の秘匿を維持する', async () => {
  for (const shadowOnly of [true, false]) {
    const report = await runDoctorWithShadowOnly(shadowOnly);

    assert.equal(report.ok, true);
    assert.equal(report.phase2Enabled, true);
    assert.deepEqual(report.commandNames, ['open', 'ops']);
    assert.deepEqual(report.requiredIntents, ['Guilds', 'GuildMessages', 'MessageContent']);
    assert.ok(report.inviteUrl?.includes(`guild_id=${DOCTOR_GUILD_ID}`));
    assert.ok(
      report.checks.some(
        (check) =>
          check.id === 'phase2.config' &&
          check.status === 'ok' &&
          check.detail.includes(`shadowOnly=${shadowOnly}`),
      ),
    );
    const ids = new Set(report.checks.map((check) => check.id));
    for (const id of BASE_CHECK_IDS) {
      assert.ok(ids.has(id), `既存チェック ${id} が残ること`);
    }

    const rendered = formatDoctorReport(report);
    assert.match(rendered, /Phase 2 Discord Preflight Doctor/);
    assert.match(rendered, /Gateway Intents required: Guilds, GuildMessages, MessageContent/);
    assert.match(rendered, /Permissions bitfield:/);
    assert.match(rendered, /Guild commands manifest: \/open, \/ops/);
    assert.match(rendered, /Result: READY/);
    assert.doesNotMatch(rendered, /DO_NOT_LEAK/);
    assert.doesNotMatch(JSON.stringify(report), /DO_NOT_LEAK/);
  }
});
