import type { ChannelId, GuildId, IsoDate, RegistrationId, Result, RoleId, TicketId, UserId } from '../../../shared/types.js';
import type { LtTicketRecord } from './types.js';

// Trusted adapter context only. Never derive IDs, roles or ACL verdict from modal fields.
export interface LtContext {
  guildId: GuildId;
  channelId: ChannelId;
  userId: UserId;
  roleIds: readonly RoleId[];
  privateChannel: boolean;
}

export type LtDraft = Partial<Pick<LtTicketRecord,
  'draftTitle' | 'draftSpeakerName' | 'draftSummary' | 'privateNotes'>>;
export interface LtProposalRef {
  ticketId: TicketId;
  eventDate: IsoDate;
  slotIndex: number;
  version: number;
}
export interface LtProposal extends LtProposalRef {
  publicTitle: string;
  publicSpeakerName: string;
  publicSummary: string;
}
export type LtCandidate = Omit<LtProposal, 'version'>;
export type LtAdjustment = Omit<LtCandidate, 'ticketId'> & { registrationId: RegistrationId };
export type LtError = 'forbidden' | 'invalid_state' | 'invalid_proposal' | 'slot_conflict'
  | 'ticket_already_confirmed' | 'channel_already_exists' | 'db_error';
export type LtResult<T> = Result<T, LtError>;

// Narrow, version-aware persistence boundary. No optional public fields at acceptance.
export interface LtStore {
  open(ctx: LtContext, draft: LtDraft): LtResult<{ ticketId: TicketId }>;
  propose(ctx: LtContext, candidate: LtCandidate): LtResult<LtProposal>;
  confirm(ctx: LtContext, ref: LtProposalRef): LtResult<{ registrationId: RegistrationId }>;
  adjust(ctx: LtContext, input: LtAdjustment): LtResult<void>;
  cancel(ctx: LtContext, id: RegistrationId, reason: string): LtResult<void>;
  finish(ctx: LtContext, id: TicketId, target: 'closed' | 'archived'): LtResult<void>;
}
