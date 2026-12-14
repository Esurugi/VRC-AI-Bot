import { SystemClock, type Clock, type RegistrationId, type TicketId } from '../../../shared/types.js';
import type { LtAdjustment, LtCandidate, LtContext, LtDraft, LtProposal, LtProposalRef, LtResult, LtStore } from '../domain/lt-ticket.js';
import { validLtSlot } from '../domain/schedule.js';
import type { OpsScheduleConfig } from '../domain/types.js';

interface ChannelStore extends LtStore {
  lookup(ctx: LtContext, operator: boolean): LtResult<{ ticketId: TicketId }>;
}

const denied = { ok: false, error: 'forbidden' } as const;
const invalid = { ok: false, error: 'invalid_proposal' } as const;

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

  private valid(input: LtCandidate | LtAdjustment): boolean {
    return validLtSlot(this.config, input.eventDate, input.slotIndex, this.clock.now())
      && typeof input.publicSpeakerName === 'string' && !!input.publicSpeakerName.trim()
      && typeof input.publicTitle === 'string' && !!input.publicTitle.trim()
      && typeof input.publicSummary === 'string';
  }

  async open(ctx: LtContext, draft: LtDraft = {}): Promise<LtResult<{ ticketId: TicketId }>> {
    return this.trusted(ctx) ? this.store.open(ctx, draft) : denied;
  }

  async lookup(ctx: LtContext): Promise<LtResult<{ ticketId: TicketId }>> {
    return this.trusted(ctx) ? this.store.lookup(ctx, this.operator(ctx)) : denied;
  }

  async propose(ctx: LtContext, input: LtCandidate): Promise<LtResult<LtProposal>> {
    if (!this.operator(ctx)) return denied;
    return this.valid(input) ? this.store.propose(ctx, input) : invalid;
  }

  async confirm(ctx: LtContext, ref: LtProposalRef): Promise<LtResult<{ registrationId: RegistrationId }>> {
    if (!this.trusted(ctx)) return denied;
    if (!Number.isSafeInteger(ref.version) || ref.version < 1
      || !validLtSlot(this.config, ref.eventDate, ref.slotIndex, this.clock.now())) return invalid;
    return this.store.confirm(ctx, ref);
  }

  async adjust(ctx: LtContext, input: LtAdjustment): Promise<LtResult<void>> {
    if (!this.operator(ctx)) return denied;
    return this.valid(input) ? this.store.adjust(ctx, input) : invalid;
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
}
