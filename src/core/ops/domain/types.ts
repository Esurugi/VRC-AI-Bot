// src/core/ops/domain/types.ts
// Core Operations domain types and interfaces
// Dependencies: shared only

import type { Result, GuildId, ChannelId, UserId, RoleId, IsoDate, IsoDateTime, TicketId, RegistrationId } from '../../../shared/types.js';

// ============================================================================
// Configuration
// ============================================================================

export interface OpsScheduleConfig {
  guildId: GuildId;
  announceChannelId: ChannelId;
  ltPanelChannelId: ChannelId;
  ticketCategoryId?: ChannelId;
  operatorRoleIds: RoleId[];
  timezone: string; // IANA timezone, e.g., 'Asia/Tokyo'
  announceWeekday: number; // 1=Mon, 2=Tue, etc.
  announceTime: string; // HH:mm in timezone
  eventTime: string; // HH:mm in timezone
  firstEventDate: IsoDate;
  skipDates: readonly IsoDate[];
  maxSlotsPerMeetup: number;
  embedTemplatePath: string;
  vrcGroupUrl: string;
  vrcCalendarFormUrl: string;
  meetupTitlePrefix: string;
}

export type LtTicketStatus = 'open' | 'proposed' | 'confirmed' | 'closed' | 'archived';

export type LtRegistrationStatus = 'confirmed' | 'cancelled';

export type VrcCalendarSubmissionStatus = 'unsubmitted' | 'submitted';

export type ScheduledDeliveryEventKey = 'weekly_announcement' | 'opening_notice';

// ============================================================================
// Private Domain Records (never exported publicly)
// ============================================================================

export interface LtTicketRecord {
  ticketId: TicketId;
  guildId: GuildId;
  ticketChannelId: ChannelId;
  applicantUserId: UserId;
  status: LtTicketStatus;
  privateNotes: string;
  draftTitle: string;
  draftSpeakerName: string;
  draftSummary: string;
  proposedEventDate?: IsoDate;
  proposedSlotIndex?: number;
  createdAt: IsoDateTime;
  updatedAt: IsoDateTime;
  closedAt?: IsoDateTime;
  archivedAt?: IsoDateTime;
}

// ============================================================================
// Public Domain Records (safe for public export)
// ============================================================================

export interface PublicLtRegistration {
  registrationId: RegistrationId;
  ticketId: TicketId | null;
  guildId: GuildId;
  eventDate: IsoDate;
  slotIndex: number;
  publicSpeakerName: string;
  publicTitle: string;
  publicSummary: string;
  status: LtRegistrationStatus;
  confirmedByUserId: UserId;
  confirmedAt: IsoDateTime;
  updatedAt: IsoDateTime;
  cancelledAt?: IsoDateTime;
  cancelReason?: string;
}

export interface MeetupOccurrenceOverride {
  eventDate: IsoDate;
  meetupNumber: number;
  titleOverride?: string;
  noteOverride?: string;
  isSkipped: boolean;
  updatedAt: IsoDateTime;
}

export interface ScheduledDeliveryRecord {
  eventKey: ScheduledDeliveryEventKey;
  occurrenceDate: IsoDate;
  channelId: ChannelId;
  messageId?: string;
  payloadHash: string;
  deliveredAt: IsoDateTime;
}

export interface VrcCalendarSubmissionRecord {
  eventDate: IsoDate;
  status: VrcCalendarSubmissionStatus;
  contentHash: string;
  submittedByUserId?: UserId;
  submittedAt?: IsoDateTime;
  note: string;
  updatedAt: IsoDateTime;
}

export interface OpeningNoticeRecord {
  eventDate: IsoDate;
  channelId: ChannelId;
  messageId?: string;
  announcedByUserId: UserId;
  announcedAt: IsoDateTime;
  extraNote: string;
}

// ============================================================================
// Public Export Bundle (for JSON export)
// ============================================================================

export interface PublicMeetupExportEntry {
  eventDate: IsoDate;
  meetupNumber: number;
  title: string;
  note?: string;
  isSkipped: boolean;
  ltSlots: PublicLtSlotExport[];
}

export interface PublicLtSlotExport {
  slotIndex: number;
  speakerName: string;
  title: string;
  summary: string;
  status: 'confirmed' | 'empty';
}

export interface PublicMeetupExportBundle {
  schemaVersion: '1.0';
  visibility: 'server_public';
  exportedAt: IsoDateTime;
  meetups: PublicMeetupExportEntry[];
}

// ============================================================================
// Discord Payload Types (for core/ops/ports - no discord.js dependency)
// ============================================================================

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbedPayload {
  title?: string;
  description?: string;
  color?: number;
  author?: { name: string; iconUrl?: string; url?: string };
  footer?: { text: string; iconUrl?: string };
  fields?: DiscordEmbedField[];
  timestamp?: string; // ISO8601
  thumbnail?: { url: string };
  image?: { url: string };
}

export type DiscordButtonStyle = 'primary' | 'secondary' | 'success' | 'danger' | 'link';

export interface DiscordButtonPayload {
  customId: string;
  label: string;
  style: DiscordButtonStyle;
  disabled?: boolean;
  emoji?: { name: string; id?: string; animated?: boolean };
}

// ============================================================================
// Repository Result Types
// ============================================================================

export type CreateTicketResult =
  | { ok: true; ticket: LtTicketRecord }
  | { ok: false; error: 'channel_already_exists' | 'db_error' };

export type UpdateTicketProposalResult =
  | { ok: true; ticket: LtTicketRecord }
  | { ok: false; error: 'ticket_not_found' | 'invalid_state' | 'db_error' };

export type ConfirmSlotResult =
  | { ok: true; registration: PublicLtRegistration }
  | { ok: false; error: 'slot_conflict' | 'ticket_already_confirmed' | 'ticket_not_found' | 'invalid_state' | 'db_error' };

export type UpdateRegistrationResult =
  | { ok: true; registration: PublicLtRegistration }
  | { ok: false; error: 'registration_not_found' | 'slot_conflict' | 'invalid_state' | 'db_error' };

export type UpsertOccurrenceOverrideResult =
  | { ok: true; override: MeetupOccurrenceOverride }
  | { ok: false; error: 'db_error' };

export type RecordScheduledDeliveryResult =
  | { ok: true; record: ScheduledDeliveryRecord }
  | { ok: false; error: 'db_error' };

export type UpsertVrcCalendarSubmissionResult =
  | { ok: true; record: VrcCalendarSubmissionRecord }
  | { ok: false; error: 'db_error' };
