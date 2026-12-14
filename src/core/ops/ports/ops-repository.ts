// src/core/ops/ports/ops-repository.ts
// OpsRepository interface - database operations for core operations
// Dependencies: shared, core/ops/domain/types

import type { Result, GuildId, ChannelId, UserId, RoleId, IsoDate, IsoDateTime, TicketId, RegistrationId } from '../../../shared/types.js';
import type {
  OpsScheduleConfig,
  LtTicketRecord,
  LtTicketStatus,
  PublicLtRegistration,
  MeetupOccurrenceOverride,
  ScheduledDeliveryRecord,
  VrcCalendarSubmissionRecord,
  OpeningNoticeRecord,
  PublicMeetupExportEntry,
  CreateTicketResult,
  UpdateTicketProposalResult,
  ConfirmSlotResult,
  UpdateRegistrationResult,
  UpsertOccurrenceOverrideResult,
  RecordScheduledDeliveryResult,
  UpsertVrcCalendarSubmissionResult,
} from '../domain/types.js';

export interface OpsRepository {
  // --- LT Tickets (Private) ---

  /**
   * Create a new LT ticket with a private Discord channel
   * Supports optional initial draft values and private notes
   */
  createTicket(params: {
    guildId: GuildId;
    ticketChannelId: ChannelId;
    applicantUserId: UserId;
    draftTitle?: string;
    draftSpeakerName?: string;
    draftSummary?: string;
    privateNotes?: string;
  }): Promise<CreateTicketResult>;

  /**
   * Find ticket by ticket ID
   */
  findTicketById(ticketId: TicketId): Promise<Result<LtTicketRecord | null, 'db_error'>>;

  /**
   * Find ticket by Discord channel ID
   */
  findTicketByChannelId(channelId: ChannelId): Promise<Result<LtTicketRecord | null, 'db_error'>>;

  /**
   * List tickets by applicant
   */
  listTicketsByApplicant(guildId: GuildId, applicantUserId: UserId): Promise<Result<LtTicketRecord[], 'db_error'>>;

  /**
   * Update ticket with proposal (proposed date, slot, draft content)
   */
  updateTicketProposal(params: {
    ticketId: TicketId;
    proposedEventDate: IsoDate;
    proposedSlotIndex: number;
    draftTitle: string;
    draftSpeakerName: string;
    draftSummary: string;
    operatorUserId: UserId;
  }): Promise<UpdateTicketProposalResult>;

  /**
   * Update ticket private notes
   */
  updateTicketPrivateNotes(ticketId: TicketId, privateNotes: string): Promise<Result<LtTicketRecord, 'ticket_not_found' | 'db_error'>>;

  /**
   * Confirm a slot from a ticket (exclusive IMMEDIATE transaction)
   * Atomically checks slot availability, creates public registration, updates ticket to 'confirmed'
   * Returns slot_conflict if another registration already holds the slot,
   * ticket_already_confirmed if this ticket already has a confirmed registration,
   * invalid_state if ticket is not in 'proposed' status
   */
  confirmSlotFromTicket(params: {
    ticketId: TicketId;
    eventDate: IsoDate;
    slotIndex: number;
    confirmedByUserId: UserId;
    publicSpeakerName?: string;
    publicTitle?: string;
    publicSummary?: string;
  }): Promise<ConfirmSlotResult>;

  /**
   * Close a ticket (mark as closed, keep channel for reference)
   */
  closeTicket(ticketId: TicketId, operatorUserId: UserId): Promise<Result<LtTicketRecord, 'ticket_not_found' | 'invalid_state' | 'db_error'>>;

  /**
   * Archive a ticket (mark as archived, channel can be locked)
   */
  archiveTicket(ticketId: TicketId, operatorUserId: UserId): Promise<Result<LtTicketRecord, 'ticket_not_found' | 'invalid_state' | 'db_error'>>;

  // --- LT Registrations (Public) ---

  /**
   * List confirmed registrations for a specific event date
   */
  listConfirmedRegistrationsByDate(guildId: GuildId, eventDate: IsoDate): Promise<Result<PublicLtRegistration[], 'db_error'>>;

  /**
   * List confirmed registrations in a date range
   */
  listConfirmedRegistrationsInRange(guildId: GuildId, fromDate: IsoDate, toDate: IsoDate): Promise<Result<PublicLtRegistration[], 'db_error'>>;

  /**
   * Find registration by ID
   */
  findRegistrationById(registrationId: RegistrationId): Promise<Result<PublicLtRegistration | null, 'db_error'>>;

  /**
   * Update registration (for rescheduling - includes slot conflict check)
   */
  updateRegistration(params: {
    registrationId: RegistrationId;
    eventDate?: IsoDate;
    slotIndex?: number;
    publicSpeakerName?: string;
    publicTitle?: string;
    publicSummary?: string;
    operatorUserId: UserId;
  }): Promise<UpdateRegistrationResult>;

  /**
   * Cancel a registration
   */
  cancelRegistration(registrationId: RegistrationId, operatorUserId: UserId, reason: string): Promise<Result<PublicLtRegistration, 'registration_not_found' | 'invalid_state' | 'db_error'>>;

  // --- Meetup Occurrences ---

  /**
   * Get occurrence override for a date
   */
  getOccurrenceOverride(eventDate: IsoDate): Promise<Result<MeetupOccurrenceOverride | null, 'db_error'>>;

  /**
   * Upsert occurrence override
   */
  upsertOccurrenceOverride(override: MeetupOccurrenceOverride): Promise<UpsertOccurrenceOverrideResult>;

  /**
   * List all occurrence overrides in a date range (for export)
   */
  listAllOccurrenceOverrides(fromDate: IsoDate, toDate: IsoDate): Promise<Result<MeetupOccurrenceOverride[], 'db_error'>>;

  // --- Scheduled Deliveries ---

  /**
   * Get scheduled delivery record
   */
  getScheduledDelivery(eventKey: 'weekly_announcement' | 'opening_notice', occurrenceDate: IsoDate): Promise<Result<ScheduledDeliveryRecord | null, 'db_error'>>;

  /**
   * Record a scheduled delivery (for deduplication)
   */
  recordScheduledDelivery(record: ScheduledDeliveryRecord): Promise<RecordScheduledDeliveryResult>;

  // --- VRC Calendar Submissions ---

  /**
   * Get VRC calendar submission record
   */
  getVrcCalendarSubmission(eventDate: IsoDate): Promise<Result<VrcCalendarSubmissionRecord | null, 'db_error'>>;

  /**
   * Upsert VRC calendar submission
   */
  upsertVrcCalendarSubmission(record: VrcCalendarSubmissionRecord): Promise<UpsertVrcCalendarSubmissionResult>;

  // --- Opening Notices ---

  /**
   * Get opening notice record
   */
  getOpeningNotice(eventDate: IsoDate): Promise<Result<OpeningNoticeRecord | null, 'db_error'>>;

  /**
   * Record opening notice
   */
  recordOpeningNotice(record: OpeningNoticeRecord): Promise<Result<OpeningNoticeRecord, 'db_error'>>;

  // --- Public Export ---

  /**
   * List public meetups for export (with confirmed LT slots)
   */
  listPublicMeetupsForExport(guildId: GuildId, fromDate: IsoDate, toDate: IsoDate): Promise<Result<PublicMeetupExportEntry[], 'db_error'>>;
}
