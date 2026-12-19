import { SystemClock, type Clock, type GuildId, type IsoDate, type RegistrationId, type TicketId } from '../../../shared/types.js';
import type {
  LtAdjustment, LtCandidate, LtContext, LtDraft, LtError, LtProposal, LtProposalRef,
  LtResult, LtStore, LtTicketSummary,
} from '../domain/lt-ticket.js';
import { diagnoseLtSlot, suggestLtSlot, type LtSlot, type OccupiedSlot } from '../domain/schedule.js';
import type { OpsScheduleConfig } from '../domain/types.js';

interface ChannelStore extends LtStore {
  occupied(guild: GuildId, dates: readonly IsoDate[]): LtResult<readonly OccupiedSlot[]>;
  lookup(ctx: LtContext, operator: boolean): LtResult<{ ticketId: TicketId }>;
}

const denied = { ok: false, error: 'forbidden' } as const;

export class LtTicketService {
  constructor(private readonly store: ChannelStore, private readonly config: OpsScheduleConfig,
    private readonly clock: Clock = SystemClock) {}

  private trusted(ctx: LtContext): boolean {
    return ctx.privateChannel === true && ctx.guildId === this.config.guildId
      && !!ctx.channelId && !!ctx.userId && ctx.channelId !== this.config.announceChannelId
      && ctx.channelId !== this.config.ltPanelChannelId;
  }

  private operator(ctx: LtContext): boolean {
    return this.trusted(ctx) && ctx.roleIds.some(role => this.config.operatorRoleIds.includes(role));
  }

  private diagnoseInput(input: LtCandidate | LtAdjustment): LtError | null {
    const slotErr = diagnoseLtSlot(this.config, input.eventDate, input.slotIndex, this.clock.now());
    if (slotErr) return slotErr;
    if (typeof input.publicSpeakerName !== 'string' || !input.publicSpeakerName.trim()
      || typeof input.publicTitle !== 'string' || !input.publicTitle.trim()
      || typeof input.publicSummary !== 'string') return 'empty_fields';
    return null;
  }

  async open(ctx: LtContext, draft: LtDraft = {}): Promise<LtResult<{ ticketId: TicketId }>> {
    return this.trusted(ctx) ? this.store.open(ctx, draft) : denied;
  }

  async saveDraft(ctx: LtContext, draft: LtDraft): Promise<LtResult<{ ticketId: TicketId }>> {
    return this.trusted(ctx) ? this.store.saveDraft(ctx, draft) : denied;
  }

  async lookup(ctx: LtContext): Promise<LtResult<{ ticketId: TicketId }>> {
    return this.trusted(ctx) ? this.store.lookup(ctx, this.operator(ctx)) : denied;
  }

  async inspect(ctx: LtContext): Promise<LtResult<LtTicketSummary>> {
    return this.operator(ctx) ? this.store.inspect(ctx) : denied;
  }

  suggest(ctx: LtContext, dates: readonly IsoDate[], previous?: LtSlot): LtResult<LtSlot | undefined> {
    if (!this.operator(ctx)) return denied;
    const occupied = this.store.occupied(ctx.guildId, previous ? [...dates, previous.eventDate] : dates);
    if (!occupied.ok) return occupied;
    return { ok: true, value: suggestLtSlot(this.config, this.clock.now(),
      dates, occupied.value, previous) };
  }

  async propose(ctx: LtContext, input: LtCandidate): Promise<LtResult<LtProposal>> {
    if (!this.operator(ctx)) return denied;
    const err = this.diagnoseInput(input);
    return err ? { ok: false, error: err } : this.store.propose(ctx, input);
  }

  async confirm(ctx: LtContext, ref: LtProposalRef): Promise<LtResult<{ registrationId: RegistrationId }>> {
    if (!this.trusted(ctx)) return denied;
    if (!Number.isSafeInteger(ref.version) || ref.version < 1) return { ok: false, error: 'invalid_proposal' };
    const slotErr = diagnoseLtSlot(this.config, ref.eventDate, ref.slotIndex, this.clock.now());
    if (slotErr) return { ok: false, error: slotErr };
    return this.store.confirm(ctx, ref);
  }

  async adjust(ctx: LtContext, input: LtAdjustment): Promise<LtResult<void>> {
    if (!this.operator(ctx)) return denied;
    const err = this.diagnoseInput(input);
    return err ? { ok: false, error: err } : this.store.adjust(ctx, input);
  }

  async cancel(ctx: LtContext, id: RegistrationId, reason: string): Promise<LtResult<void>> {
    return this.operator(ctx) ? this.store.cancel(ctx, id, reason) : denied;
  }

  async close(ctx: LtContext, id: TicketId): Promise<LtResult<void>> {
    return this.operator(ctx) ? this.store.finish(ctx, id, 'closed') : denied;
  }

  async archive(ctx: LtContext, id: TicketId): Promise<LtResult<void>> {
    return this.operator(ctx) ? this.store.finish(ctx, id, 'archived') : denied;
  }

  async closeAndArchive(ctx: LtContext, id: TicketId): Promise<LtResult<void>> {
    return this.operator(ctx) ? this.store.closeAndArchive(ctx, id) : denied;
  }
}
