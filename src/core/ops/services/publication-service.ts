import { Result, type Clock, type IsoDate, type UserId, type ChannelId } from '../../../shared/types.js';
import { formatIsoDateTime, formatIsoDateJst, isWithinAnnouncementWindow } from '../../../shared/time-jst.js';
import type { OpsScheduleConfig, PublicMeetupExportBundle, ScheduledDeliveryEventKey, DiscordEmbedPayload } from '../domain/types.js';
import { publicEntry, validMonday } from '../domain/public-export.js';
import { announcement, readPublicationTemplate } from '../domain/announcement.js';
import { calendarJson } from '../domain/vrc-calendar.js';
import { openingNotice } from '../domain/opening-notice.js';
import type { DiscordOpsPort } from '../ports/discord-ops-port.js';
import type { PublicationRepository, Attempt } from '../ports/publication-repository.js';

type Sender = Pick<DiscordOpsPort, 'postWeeklyAnnouncement' | 'postOpeningNotice'>;
type Dispatch = { attempt: Attempt; embed: DiscordEmbedPayload; content: string };
type Outcome = Result<string, string>;

export class PublicationService {
  private readonly template: ReturnType<typeof readPublicationTemplate>;

  constructor(private readonly config: OpsScheduleConfig, template: unknown,
    private readonly repo: PublicationRepository, private readonly discord: Sender, private readonly clock: Clock) {
    this.template = readPublicationTemplate(template);
  }

  private run<T>(work: () => T): Result<T,string> {
    try { return Result.ok(this.repo.atomic(work)); }
    catch (e) {
      const known = ['invalid_date','skipped','invalid_slots','embed_too_long','stale_calendar','configured_skip','invalid_actor'];
      return Result.err(e instanceof Error && known.includes(e.message) ? e.message : 'db_error');
    }
  }

  private entry(date: IsoDate, allowSkipped = false) {
    if (!validMonday(date,this.config)) throw new Error('invalid_date');
    const skipped = [...this.config.skipDates,...this.repo.skipped()];
    if (!allowSkipped && skipped.includes(date)) throw new Error('skipped');
    return publicEntry(this.config,date,skipped,this.repo.override(date),this.repo.slots(this.config.guildId,date));
  }

  exportPublic(dates: readonly IsoDate[]): Result<PublicMeetupExportBundle,string> {
    return this.run<PublicMeetupExportBundle>(() => ({
      schemaVersion: '1.0', visibility: 'server_public', exportedAt: formatIsoDateTime(this.clock.now()),
      meetups: [...new Set(dates)].sort().map(d => this.entry(d,true))
    }));
  }

  getOccurrence(date: IsoDate): Result<{ title: string; note: string; isSkipped: boolean }, string> {
    return this.run(() => {
      if (!validMonday(date, this.config)) throw new Error('invalid_date');
      const override = this.repo.override(date);
      const skipped = [...this.config.skipDates, ...this.repo.skipped()];
      return {
        title: override?.title ?? '',
        note: override?.note ?? '',
        isSkipped: skipped.includes(date),
      };
    });
  }

  adjust(date: IsoDate, title: string, note: string, skipped: boolean) {
    return this.run(() => {
      if (!validMonday(date,this.config)) throw new Error('invalid_date');
      if (!skipped && this.config.skipDates.includes(date)) throw new Error('configured_skip');
      const skips = [...this.config.skipDates,...this.repo.skipped().filter(d => d !== date)];
      if (skipped) skips.push(date);
      const entry = publicEntry(this.config,date,skips,{ title: title.trim(), note: note.trim() },
        this.repo.slots(this.config.guildId,date));
      if (!skipped) {
        announcement(entry,this.config,this.template);
        openingNotice(entry,this.config,'');
      }
      this.repo.adjust(date,entry.meetupNumber,title.trim(),note.trim(),skipped,formatIsoDateTime(this.clock.now()));
    });
  }

  private calendarStatus(date: IsoDate, hash: string) {
    const previous = this.repo.calendar(date);
    if (!previous) return 'unsubmitted';
    return previous.hash === hash ? previous.status : previous.status + '_changed';
  }

  prepareCalendar(date: IsoDate) {
    return this.run(() => {
      const json = calendarJson(this.entry(date),this.config);
      const hash = this.repo.digest(json);
      if (this.repo.calendar(date)?.status !== 'submitted')
        this.repo.recordCalendar(date,hash,null,formatIsoDateTime(this.clock.now()));
      const status = this.calendarStatus(date,hash);
      const text = ['入力用データ（掲載状況は未確認）',json,
        '公式サイトの登録フォームで内容を確認し、手動で提出してください。',this.config.vrcCalendarFormUrl,
        '提出後は Discord の「提出済みにする」ボタンで記録してください。変更時は提出内容と再照合してください。',
        '状態: ' + status, 'hash: ' + hash].join('\n');
      return { text, hash, status };
    });
  }

  setCalendar(date: IsoDate, actor: UserId, submitted: boolean, expectedHash: string) {
    return this.run(() => {
      if (!actor) throw new Error('invalid_actor');
      const hash = this.repo.digest(calendarJson(this.entry(date),this.config));
      if (hash !== expectedHash) throw new Error('stale_calendar');
      this.repo.recordCalendar(date,hash,submitted ? actor : null,formatIsoDateTime(this.clock.now()));
    });
  }

  private payload(embed: DiscordEmbedPayload, opening: boolean) {
    const content = opening ? '@everyone 開場しました' : '@everyone 今週の集会告知';
    return { content, hash: this.repo.digest(JSON.stringify([this.config.announceChannelId,content,embed])) };
  }

  preview(date: IsoDate) {
    return this.run(() => {
      const entry = this.entry(date);
      const embed = announcement(entry,this.config,this.template);
      const prior = this.repo.delivery('weekly_announcement',date);
      const weeklyStatus = prior?.status === 'sent' && prior.hash !== this.payload(embed,false).hash
        ? 'sent_changed' : prior?.status ?? 'unsent';
      const calendarStatus = this.calendarStatus(date,this.repo.digest(calendarJson(entry,this.config)));
      return { embed, weeklyStatus, calendarStatus };
    });
  }

  testWeekly(date: IsoDate, channelId: ChannelId) {
    return this.testSend(date,channelId);
  }

  testOpening(date: IsoDate, channelId: ChannelId, note = '') {
    return this.testSend(date,channelId,note);
  }

  private async testSend(date: IsoDate, channelId: ChannelId, note?: string): Promise<Outcome> {
    const preview = this.run(() => note === undefined
      ? announcement(this.entry(date),this.config,this.template)
      : openingNotice(this.entry(date),this.config,note));
    if (!preview.ok) return preview;
    const params = { channelId, embed: preview.value, content: '【テスト】', allowEveryoneMention: false };
    try {
      const result = note === undefined ? await this.discord.postWeeklyAnnouncement(params)
        : await this.discord.postOpeningNotice(params);
      return result.ok && result.value.trim() ? result : Result.err('test_failed');
    } catch { return Result.err('test_failed'); }
  }

  tick(): Promise<Outcome> {
    return this.dispatch('weekly_announcement',null,'');
  }

  open(actor: UserId, note = ''): Promise<Outcome> {
    return this.dispatch('opening_notice',actor,note);
  }

  private async dispatch(key: ScheduledDeliveryEventKey, actor: UserId | null, note: string): Promise<Outcome> {
    const opening = key === 'opening_notice';
    const claim = this.run<Dispatch | string>(() => {
      const now = this.clock.now();
      const date = formatIsoDateJst(now);
      const c = this.config;
      if (opening && !actor) throw new Error('invalid_actor');
      if (!opening && (!validMonday(date,c) ||
          !isWithinAnnouncementWindow(now,c.announceTime,c.eventTime,c.announceWeekday,date))) return 'outside_window';
      const prior = this.repo.delivery(key,date);
      if (prior) return prior.status === 'sent' ? 'already_sent' : 'delivery_unknown';
      const entry = this.entry(date,true);
      if (entry.isSkipped) return 'skipped';
      const embed = opening ? openingNotice(entry,c,note) : announcement(entry,c,this.template);
      const { content, hash } = this.payload(embed,opening);
      const attempt = { key, date, channel: c.announceChannelId, hash, at: formatIsoDateTime(now) };
      this.repo.reserve(attempt);
      return { attempt, embed, content };
    });
    if (!claim.ok) return claim;
    if (typeof claim.value === 'string') {
      if (claim.value === 'delivery_unknown' || (opening && claim.value === 'skipped')) return Result.err(claim.value);
      return Result.ok(claim.value);
    }
    const { attempt, embed, content } = claim.value;
    const params = { channelId: attempt.channel, embed, content, allowEveryoneMention: true };
    try {
      const sent = opening ? await this.discord.postOpeningNotice(params) : await this.discord.postWeeklyAnnouncement(params);
      if (sent.ok && sent.value.trim()) {
        this.repo.finish(attempt,sent.value,formatIsoDateTime(this.clock.now()),actor,note);
        return sent;
      }
    } catch { /* Unknown remote outcome or commit failure: never free this reservation. */ }
    try { this.repo.unknown(attempt); } catch { /* Durable pending also blocks retries. */ }
    return Result.err('delivery_unknown');
  }
}
