// Minimal unimplemented entry seam for Phase 2 Lane 4 (Governance) RED verification.
// Real authorization, review escalation, and audit workflows are intentionally unimplemented here.

export interface GovernanceOptions {
  now: () => number;
  operatorRole: string;
  reviewThreshold: number;
}

export interface GovernanceActor {
  readonly guildId: string;
  readonly userId: string;
  readonly roles: readonly string[];
  readonly verified: boolean;
}

export interface GovernanceDraft {
  readonly id: string;
  readonly guildId: string;
  readonly authorId: string;
  readonly version: number;
  readonly scope: string;
  readonly expiresAt: number;
}

export interface GovernancePostInput {
  readonly eventId: string;
  readonly text: string;
}

export interface GovernanceApproveInput {
  readonly eventId: string;
  readonly draftId: string;
  readonly version: number;
  readonly scope: string;
}

export interface GovernanceCaseTarget {
  readonly caseId: string;
  readonly guildId: string;
  readonly userId: string;
}

export interface PrivateApprovalRecordedEffect {
  readonly kind: 'private-approval-recorded';
  readonly draftId: string;
  readonly version: number;
  readonly actorId: string;
}

export type GovernanceEffect = PrivateApprovalRecordedEffect;
export type GovernanceStage = 'none' | 'warning' | 'human-review';
export type GovernanceVisibility = 'ephemeral' | 'public';

export interface GovernancePostResult {
  readonly approved: boolean;
  readonly duplicate: boolean;
  readonly stage: GovernanceStage;
  readonly effects: GovernanceEffect[];
  readonly caseId: string | undefined;
  readonly message: string;
}

export interface GovernanceApproveResult {
  readonly approved: boolean;
  readonly duplicate: boolean;
  readonly visibility: GovernanceVisibility;
  readonly effects: GovernanceEffect[];
}

export interface GovernanceCaseResult {
  readonly allowed: boolean;
  readonly visibility: GovernanceVisibility;
  readonly stage: GovernanceStage;
  readonly effects: GovernanceEffect[];
}

export interface GovernanceService {
  registerDraft(draft: GovernanceDraft): Promise<void>;
  post(actor: GovernanceActor, input: GovernancePostInput): Promise<GovernancePostResult>;
  approve(actor: GovernanceActor, input: GovernanceApproveInput): Promise<GovernanceApproveResult>;
  inspect(actor: GovernanceActor, target: GovernanceCaseTarget): Promise<GovernanceCaseResult>;
  undo(actor: GovernanceActor, target: GovernanceCaseTarget): Promise<GovernanceCaseResult>;
}

export function createGovernance(_options: GovernanceOptions): GovernanceService {
  return {
    async registerDraft() {},
    async post() {
      return {
        approved: false,
        duplicate: false,
        stage: 'none',
        effects: [],
        caseId: undefined,
        message: '',
      };
    },
    async approve() {
      return {
        approved: false,
        duplicate: false,
        visibility: 'ephemeral',
        effects: [],
      };
    },
    async inspect() {
      return {
        allowed: false,
        visibility: 'ephemeral',
        stage: 'none',
        effects: [],
      };
    },
    async undo() {
      return {
        allowed: false,
        visibility: 'ephemeral',
        stage: 'none',
        effects: [],
      };
    },
  };
}
