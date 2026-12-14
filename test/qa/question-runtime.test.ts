import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { Events, type Client } from 'discord.js';
import { start, type Runtime } from '../../src/app/lifecycle.js';
import { Result } from '../../src/shared/types.js';

// Proposed optional Runtime.questions. No second login, command registration or new imports.
// The fake transport emits Discord-shaped packets. The real lifecycle owns routing,
// generation fencing, evidence mapping, progress, splitting and rejection.
type Request = {
  messageId: string; replyToId: string; attachmentIds: string[]; question: string;
  generation: number; progress: (fact: string) => Promise<void>;
};
type Answer = {
  body: string; claims?: { text: string; source?: string; contrary?: boolean }[];
};
type Processor = (r: Request) => Promise<Answer>;
type Packet = {
  channelId: string; messageId: string; content: string;
  kind: 'progress' | 'answer' | 'stopped' | 'complete';
  allowedMentions: { parse: string[]; repliedUser: boolean; users?: string[]; roles?: string[] };
};
type Source = { id: string; url: string; kind: 'original' | 'practice'; body?: string; snippet?: string };
const guild = '100000000000000001', thread = '100000000000000002', bot = '100000000000000003';
const user = '100000000000000004', original = '100000000000000005';
const reply = '100000000000000006', image = '100000000000000007';
const simple: Processor = async () => ({ body: '説明本文' });
async function setup(explain = simple, research = simple, sources: Source[] = [], enabled = true) {
  const bus = Object.assign(new EventEmitter(), {
    user: { id: bot }, guilds: { cache: new Map([[guild, {}]]) },
  });
  let now = 100000, logins = 0;
  const packets: Packet[] = [], calls: [string, Request][] = [], external: string[] = [];
  const observe = (name: string, fn: Processor) => (r: Request) => {
    calls.push([name, r]); return fn(r);
  };
  const runtime = {
    applicationId: bot, guildId: guild,
    gateway: {
      login: async () => { logins++; return Result.ok<void, string>(undefined); },
      isReady: () => true, getClient: () => bus as unknown as Client<boolean>, stop: async () => {},
    },
    handle: async () => {}, tick: async () => Result.ok<string, string>('ok'), close: () => {},
    ...(enabled ? { questions: {
      channelIds: [thread], now: () => now,
      classify: async (text: string) => { external.push(text); return text.startsWith('調査') ? 'research' : 'explain'; },
      explain: observe('explain', explain), research: observe('research', research),
      sources: async () => { external.push('sources'); return sources; },
      send: async (p: Packet) => { packets.push(p); },
    } } : {}),
  } satisfies Runtime & { questions?: unknown };
  const stop = await start(runtime);
  assert.equal(logins, 1);
  async function message(content: string, target = bot, channelId = thread, id = original) {
    bus.emit(Events.MessageCreate, {
      guildId: guild, channelId, id, content, author: { id: user, bot: false },
      reference: target ? { messageId: reply, channelId, guildId: guild } : null,
      fetchReference: async () => ({ id: reply, author: { id: target }, guildId: guild, channelId }),
      mentions: { users: new Map(), repliedUser: target ? { id: target } : null },
      attachments: new Map([[image, { id: image, name: 'a.png' }]]),
    });
    await flush();
  }
  async function change(who = user, channelId = thread, mode = 'research') {
    bus.emit(Events.InteractionCreate, {
      id: String(++now), guildId: guild, user: { id: who }, channelId,
      isChatInputCommand: () => true, commandName: 'workflow-switch',
      options: { getString: (key: string) => key === 'message' ? original : key === 'mode' ? mode : null },
      reply: async () => {}, deferReply: async () => {}, editReply: async () => {},
    });
    await flush();
  }
  return { packets, calls, external, stop, message, change, advance: () => { now += 90000; } };
}

test('Q01 default silent; allowed reply retains message and attachment identity', async () => {
  const off = await setup(simple, simple, [], false);
  try { await off.message('原文'); assert.equal(off.calls.length, 0); } finally { await off.stop(); }
  const h = await setup();
  try {
    await h.message('？', '', thread, '111111111111111111');
    await h.message('', '', thread, '111111111111111112');
    await h.message('原文', '111111111111111115', thread, '111111111111111113');
    await h.message('原文', bot, '111111111111111116', '111111111111111114');
    assert.deepEqual([h.calls.length, h.external.length, h.packets.length], [0, 0, 0]);
    await h.message('原文');
    assert.deepEqual(h.calls.map(([k,r]) => [k,r.messageId,r.replyToId,r.attachmentIds]),
      [['explain',original,reply,[image]]]);
    assert.deepEqual(h.packets.filter(p => p.kind === 'answer').map(p => [p.channelId,p.messageId]), [[thread,original]]);
  } finally { await h.stop(); }
});

test('Q02 switch only by owner in place; fence delayed generation', async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const h = await setup(async r => {
    if (r.generation === 1) { await wait; await r.progress('旧進捗'); return { body: '旧結果' }; }
    return { body: '新解説' };
  }, async () => ({ body: '新調査' }));
  try {
    await h.message('原文A');
    await h.change('111111111111111117'); await h.change(user,'111111111111111118');
    assert.equal(h.calls.length, 1);
    await h.change(); release(); await flush();
    await h.change(user,thread,'explain');
    assert.deepEqual(h.calls.map(([k,r]) => [k,r.question,r.generation]),
      [['explain','原文A',1],['research','原文A',2],['explain','原文A',3]]);
    assert.doesNotMatch(h.packets.map(p => p.content).join(''), /旧進捗|旧結果/);
    assert.deepEqual(h.packets.filter(p => p.kind === 'answer').map(p => [p.channelId,p.messageId,p.content]),
      [[thread,original,'新調査'],[thread,original,'新解説']]);
  } finally { release(); await h.stop(); }
});

test('Q03 number by first citation, separate contrary and unknown evidence', async () => {
  const sources: Source[] = [
    {id:'B',kind:'practice',url:'https://example.org/b',body:'乙'},
    {id:'A',kind:'original',url:'https://example.org/a',body:'甲、丙'},
    {id:'C',kind:'practice',url:'https://example.org/c',snippet:'断片'},
    {id:'D',kind:'original',url:'https://example.org/d',body:'逆の結果'},
  ];
  const h = await setup(simple, async () => ({ body:'調査結果', claims:[
    {text:'甲',source:'A'},{text:'乙',source:'B'},{text:'丙',source:'A'},
    {text:'断片',source:'C'},{text:'逆の結果',source:'D',contrary:true},{text:'仮説E'},
  ] }), sources);
  try {
    await h.message('調査してください');
    const out = h.packets.filter(p => p.kind === 'answer').map(p => p.content).join('');
    assert.match(out,/甲\s*\[1\][\s\S]*乙\s*\[2\][\s\S]*丙\s*\[1\]/);
    assert.match(out,/\[1\][^\n]*原著[^\n]*https:\/\/example\.org\/a/);
    assert.match(out,/\[2\][^\n]*実務[^\n]*https:\/\/example\.org\/b/);
    assert.doesNotMatch(out,/example\.org\/c|断片\s*\[\d+\]/);
    assert.match(out,/反証[^\n]*逆の結果\s*\[3\]/);
    assert.match(out,/\[3\][^\n]*https:\/\/example\.org\/d/);
    assert.match(out,/未確認[^\n]*仮説E/);
  } finally { await h.stop(); }
});

test('Q04 real progress once, distinct terminal states, lossless safe chunks', async () => {
  const atom = '```ts\nconst n = 1;\n```\nhttps://example.org/a?q=1\n';
  const body = '説明😀。'.repeat(350) + atom + '後半😀。'.repeat(350) + '@everyone';
  for (const abort of [true,false]) {
    let advance!: () => void;
    const h = await setup(simple, async r => {
      advance(); await r.progress('一次資料を発見'); advance(); await r.progress('一次資料を発見');
      if (abort) throw new Error('interrupted');
      return { body };
    });
    advance = h.advance;
    try {
      await h.message('調査してください');
      assert.deepEqual(h.packets.filter(p => p.kind === 'progress').map(p => p.content.includes('一次資料を発見')), [true]);
      const terminal = h.packets.filter(p => ['complete','stopped'].includes(p.kind));
      assert.deepEqual(terminal.map(p => p.kind), [abort ? 'stopped' : 'complete']);
      assert.match(terminal[0]!.content,abort ? /中断|停止/ : /完了/);
      assert.equal(h.packets.at(-1),terminal[0]);
      for (const p of h.packets) {
        assert.deepEqual([p.channelId,p.messageId],[thread,original]);
        assert.deepEqual(p.allowedMentions.parse,[]);
        assert.equal(p.allowedMentions.repliedUser,false);
        assert.deepEqual([p.allowedMentions.roles ?? [],p.allowedMentions.users ?? []],[[],[]]);
      }
      const chunks = h.packets.filter(p => p.kind === 'answer').map(p => p.content);
      if (abort) { assert.equal(chunks.length,0); continue; }
      assert.ok(chunks.length > 1);
      assert.equal(chunks.join(''),body);
      assert.ok(chunks.some(c => c.includes('https://example.org/a?q=1')));
      assert.ok(chunks.some(c => c.includes('```ts\nconst n = 1;\n```')));
      for (const c of chunks) {
        assert.ok(c.length <= 2000);
        assert.doesNotMatch(c,/^[\uDC00-\uDFFF。、]|[\uD800-\uDBFF]$/);
      }
    } finally { await h.stop(); }
  }
});
