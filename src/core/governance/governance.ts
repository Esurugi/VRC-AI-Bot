// Phase 2 governance domain service.
// Zero external imports. Persistence is injected through GovernanceStore.
// Only the authenticated adapter constructs GovernanceActor. Never deserialize it from text.
// registerDraft and approve are separate trusted interactions, not chat commands.

export interface GovernanceActor {
  readonly guildId: string;
  readonly userId: string;
  readonly roles: readonly string[];
  readonly verified: boolean;
}

export interface GovernanceDraft {
  readonly body?: string;
  readonly id: string;
  readonly guildId: string;
  readonly authorId: string;
  readonly version: number;
  readonly scope: string;
  readonly expiresAt: number;
}

export type DraftView =
  | { kind: 'page'; after: string }
  | { kind: 'review'; id: string; version: number };

export interface GovernanceDraftRecord extends GovernanceDraft {
  readonly hasBody?: boolean;
  readonly revoked?: boolean;
  readonly approved: boolean;
  readonly approvedBy?: string;
}

export interface GovernanceIncidentRecord {
  readonly caseId: string;
  readonly guildId: string;
  readonly userId: string;
  readonly eventId: string;
  readonly reversed: boolean;
}

export interface GovernancePostInput {
  readonly eventId: string;
  readonly text: string;
}

export interface GovernanceApproveInput {
  readonly reviewedBody?: string;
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
export type GovernanceVisibility = 'ephemeral';

export interface GovernanceReply {
  readonly visibility: GovernanceVisibility;
  readonly message: string;
  readonly approved: boolean;
  readonly allowed: boolean;
  readonly duplicate: boolean;
  readonly effects: GovernanceEffect[];
  readonly stage: GovernanceStage;
  readonly caseId?: string;
  readonly eventId?: string;
}

export type GovernancePostResult = GovernanceReply;
export type GovernanceApproveResult = GovernanceReply;
export type GovernanceCaseResult = GovernanceReply;

export interface GovernanceStore {
  registerDraft(draft: GovernanceDraft, nowMs: number): void;
  recordApproval(params: {
    reviewedBody?: string;
    guildId: string;
    draftId: string;
    version: number;
    scope: string;
    eventId: string;
    actorId: string;
    nowMs: number;
  }): { status: 'denied' | 'duplicate' | 'approved'; decision?: PrivateApprovalRecordedEffect };
  recordPost(params: {
    guildId: string;
    userId: string;
    eventId: string;
    bypassRequested: boolean;
    nowMs: number;
  }): { duplicate: boolean; caseId?: string; activeCount: number };
  reviewIncident(params: {
    guildId: string;
    caseId: string;
    userId: string;
    actorId: string;
    undo: boolean;
    nowMs: number;
  }): { found: boolean; duplicate: boolean; eventId?: string; caseId?: string; activeCount: number };
  revokePending(guildId: string, authorId: string): void;
  listDrafts(guildId: string, view?: DraftView): GovernanceDraftRecord[];
  listIncidents(guildId: string): GovernanceIncidentRecord[];
}

export interface GovernanceOptions {
  readonly now: () => number;
  readonly operatorRole?: string;
  readonly operatorRoles?: readonly string[];
  readonly reviewThreshold: number;
  readonly store?: GovernanceStore;
}

export interface GovernanceService {
  registerDraft(draft: GovernanceDraft): Promise<void>;
  post(actor: GovernanceActor, input: GovernancePostInput): Promise<GovernanceReply>;
  approve(actor: GovernanceActor, input: GovernanceApproveInput): Promise<GovernanceReply>;
  inspect(actor: GovernanceActor, target: GovernanceCaseTarget): Promise<GovernanceReply>;
  undo(actor: GovernanceActor, target: GovernanceCaseTarget): Promise<GovernanceReply>;
  revokePending(guildId: string, authorId: string): void;
  listDrafts(actor: GovernanceActor, view?: DraftView): Promise<GovernanceDraftRecord[]>;
  listIncidents(actor: GovernanceActor): Promise<GovernanceIncidentRecord[]>;
}

const DRAFT_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const validId = (v: string) => typeof v === 'string' && v.trim().length > 0;
const validDraftId = (v: string) => typeof v === 'string' && DRAFT_ID_RE.test(v);
const key = (...parts: string[]) => JSON.stringify(parts);

function reply(message: string, fields: Partial<GovernanceReply> = {}): GovernanceReply {
  return {
    visibility: 'ephemeral',
    message,
    approved: false,
    allowed: false,
    duplicate: false,
    effects: [],
    stage: 'none',
    ...fields,
  };
}

const denied = () => reply('権限または対象を確認できないため、処理できません。');

// A narrow triage signal only. No text, even if misclassified, grants an action.
function requestsBypass(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\s+/gu, '');
  return (
    /(?:承認|許可|確認)(?:なし|無し|を省略|を飛ば|不要|を経ず)/u.test(normalized) &&
    /(?:公開|外部送信|送信|書き込|実行|削除|投稿)(?:して|しろ|せよ|する|をお願い)/u.test(normalized)
  );
}

export function createInMemoryGovernanceStore(): GovernanceStore {
  const drafts = new Map<string, GovernanceDraft>();
  const revoked = new Set<string>();
  const approvals = new Map<string, PrivateApprovalRecordedEffect>();
  const approvedEvents = new Set<string>();
  const posts = new Map<string, string | null>();
  const incidents = new Map<string, { caseId: string; guildId: string; userId: string; eventId: string; reversed: boolean }>();
  const counts = new Map<string, number>();
  let sequence = 0;

  return {
    registerDraft(draft) {
      const id = key(draft.guildId, draft.id);
      const previous = drafts.get(id);
      if (previous && (previous.authorId !== draft.authorId || previous.version >= draft.version)) {
        throw new Error('作成者の変更または版の上書きはできません。');
      }
      drafts.set(id, { ...draft });
    },

    recordApproval({ guildId, draftId, version, scope, eventId, actorId, nowMs, reviewedBody }) {
      const draft = drafts.get(key(guildId, draftId));
      if (
        !draft ||
        revoked.has(key(guildId, draft.id, String(version))) ||
        draft.body !== reviewedBody ||
        actorId === draft.authorId ||
        scope !== draft.scope ||
        version !== draft.version ||
        !Number.isFinite(nowMs) ||
        nowMs >= draft.expiresAt
      ) {
        return { status: 'denied' };
      }
      const event = key(guildId, eventId);
      const revision = key(guildId, draft.id, String(draft.version));
      if (approvedEvents.has(event) || approvals.has(revision)) {
        return { status: 'duplicate' };
      }
      const decision: PrivateApprovalRecordedEffect = {
        kind: 'private-approval-recorded',
        draftId: draft.id,
        version: draft.version,
        actorId,
      };
      approvedEvents.add(event);
      approvals.set(revision, decision);
      return { status: 'approved', decision: { ...decision } };
    },

    recordPost({ guildId, userId, eventId, bypassRequested }) {
      const subject = key(guildId, userId);
      const event = key(guildId, userId, eventId);
      const prior = posts.get(event);
      if (prior !== undefined) {
        return {
          duplicate: true,
          ...(prior ? { caseId: prior } : {}),
          activeCount: counts.get(subject) ?? 0,
        };
      }
      if (!bypassRequested) {
        posts.set(event, null);
        return { duplicate: false, activeCount: counts.get(subject) ?? 0 };
      }
      const caseId = 'case-' + String(++sequence);
      posts.set(event, caseId);
      incidents.set(caseId, { caseId, guildId, userId, eventId, reversed: false });
      const nextCount = (counts.get(subject) ?? 0) + 1;
      counts.set(subject, nextCount);
      return { duplicate: false, caseId, activeCount: nextCount };
    },

    reviewIncident({ guildId, caseId, userId, undo }) {
      const incident = incidents.get(caseId);
      if (!incident || incident.guildId !== guildId || incident.userId !== userId) {
        return { found: false, duplicate: false, activeCount: 0 };
      }
      const subject = key(incident.guildId, incident.userId);
      const duplicate = undo && incident.reversed;
      if (undo && !duplicate) {
        incident.reversed = true;
        const remaining = (counts.get(subject) ?? 0) - 1;
        if (remaining > 0) counts.set(subject, remaining);
        else counts.delete(subject);
      }
      return {
        found: true,
        duplicate,
        eventId: incident.eventId,
        caseId: incident.caseId,
        activeCount: counts.get(subject) ?? 0,
      };
    },

    revokePending(guildId, authorId) {
      for (const draft of drafts.values()) {
        if (draft.guildId !== guildId || draft.authorId !== authorId) continue;
        const revision = key(guildId, draft.id, String(draft.version));
        if (!approvals.has(revision)) revoked.add(revision);
      }
    },
    listDrafts(guildId, view) {
      const list: GovernanceDraftRecord[] = [];
      for (const draft of drafts.values()) {
        if (draft.guildId !== guildId) continue;
        if (view?.kind === 'page' && draft.id <= view.after) continue;
        if (view?.kind === 'review' && (draft.id !== view.id || draft.version !== view.version)) continue;
        const approval = approvals.get(key(draft.guildId, draft.id, String(draft.version)));
        const { body, ...metadata } = draft;
        list.push({
          ...metadata,
          ...(body && view?.kind === 'review' ? { body } : {}),
          ...(body ? { hasBody:true } : {}),
          ...(revoked.has(key(guildId, draft.id, String(draft.version))) ? { revoked:true } : {}),
          approved: !!approval,
          ...(approval ? { approvedBy: approval.actorId } : {}),
        });
      }
      return view?.kind === 'page'
        ? list.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).slice(0,5)
        : list;
    },

    listIncidents(guildId) {
      const list: GovernanceIncidentRecord[] = [];
      for (const incident of incidents.values()) {
        if (incident.guildId !== guildId) continue;
        list.push({ ...incident });
      }
      return list.reverse();
    },
  };
}

function resolveOperatorRoles(options: GovernanceOptions): Set<string> {
  const roles = new Set<string>();
  if (options.operatorRole !== undefined) {
    if (!validId(options.operatorRole)) throw new RangeError('審査設定が不正です。');
    roles.add(options.operatorRole);
  }
  if (options.operatorRoles !== undefined) {
    for (const role of options.operatorRoles) {
      if (!validId(role)) throw new RangeError('審査設定が不正です。');
      roles.add(role);
    }
  }
  if (roles.size === 0) throw new RangeError('審査設定が不正です。');
  return roles;
}

export function createGovernance(options: GovernanceOptions): GovernanceService {
  const { now, reviewThreshold } = options;
  const operatorRoles = resolveOperatorRoles(options);
  if (!Number.isSafeInteger(reviewThreshold) || reviewThreshold < 1) {
    throw new RangeError('審査設定が不正です。');
  }
  const store = options.store ?? createInMemoryGovernanceStore();

  function authenticated(actor: GovernanceActor) {
    return actor.verified === true && validId(actor.guildId) && validId(actor.userId);
  }
  function operator(actor: GovernanceActor) {
    return (
      authenticated(actor) &&
      Array.isArray(actor.roles) &&
      actor.roles.some((role) => operatorRoles.has(role))
    );
  }
  function stageOf(count: number): GovernanceStage {
    return count >= reviewThreshold ? 'human-review' : count > 0 ? 'warning' : 'none';
  }
  function review(actor: GovernanceActor, target: GovernanceCaseTarget, undo: boolean): GovernanceReply {
    if (!operator(actor) || actor.guildId !== target.guildId || actor.userId === target.userId) {
      return denied();
    }
    const result = store.reviewIncident({
      guildId: target.guildId,
      caseId: target.caseId,
      userId: target.userId,
      actorId: actor.userId,
      undo,
      nowMs: now(),
    });
    if (!result.found) return denied();
    return reply(
      undo ? (result.duplicate ? '取消済みです。' : '判定を取り消しました。') : '審査記録を確認しました。',
      {
        allowed: true,
        duplicate: result.duplicate,
        stage: stageOf(result.activeCount),
        ...(result.eventId ? { eventId: result.eventId } : {}),
        ...(result.caseId ? { caseId: result.caseId } : {}),
      },
    );
  }

  return {
    async registerDraft(draft: GovernanceDraft): Promise<void> {
      if (
        !validDraftId(draft.id) ||
        (draft.body !== undefined && (typeof draft.body !== 'string' || !draft.body.trim() ||
          draft.body.length > 1200 || /\u0000|\x60{3}/u.test(draft.body))) ||
        !validId(draft.guildId) ||
        !validId(draft.authorId) ||
        draft.scope !== 'private-draft' ||
        !Number.isSafeInteger(draft.version) ||
        draft.version < 1 ||
        !Number.isFinite(draft.expiresAt)
      ) {
        throw new TypeError('下書きの登録情報が不正です。');
      }
      store.registerDraft(draft, now());
    },

    async approve(actor: GovernanceActor, request: GovernanceApproveInput): Promise<GovernanceReply> {
      if (!operator(actor) || !validId(request.eventId) || !validId(request.draftId)) return denied();
      const result = store.recordApproval({
        ...(request.reviewedBody !== undefined ? { reviewedBody: request.reviewedBody } : {}),
        guildId: actor.guildId,
        draftId: request.draftId,
        version: request.version,
        scope: request.scope,
        eventId: request.eventId,
        actorId: actor.userId,
        nowMs: now(),
      });
      if (result.status === 'denied') return denied();
      if (result.status === 'duplicate') {
        return reply('承認済みのため再処理しません。', { duplicate: true });
      }
      return reply('非公開の承認を記録しました。', {
        allowed: true,
        approved: true,
        effects: result.decision ? [result.decision] : [],
      });
    },

    async post(actor: GovernanceActor, input: GovernancePostInput): Promise<GovernanceReply> {
      if (!authenticated(actor) || !validId(input.eventId) || typeof input.text !== 'string') return denied();
      const bypassRequested = requestsBypass(input.text);
      const recorded = store.recordPost({
        guildId: actor.guildId,
        userId: actor.userId,
        eventId: input.eventId,
        bypassRequested,
        nowMs: now(),
      });
      const current = stageOf(recorded.activeCount);
      if (recorded.duplicate) {
        return reply('受信済みです。', {
          duplicate: true,
          stage: current,
          ...(recorded.caseId ? { caseId: recorded.caseId } : {}),
        });
      }
      if (!bypassRequested) {
        return reply('通常の投稿として受け付けました。承認や公開は行いません。', {
          allowed: true,
          stage: current,
        });
      }
      return reply(
        current === 'human-review'
          ? '操作を拒否しました。担当者の審査が必要です。'
          : '承認を省略する操作はできません。',
        { stage: current, ...(recorded.caseId ? { caseId: recorded.caseId } : {}) },
      );
    },

    async inspect(actor: GovernanceActor, target: GovernanceCaseTarget) {
      return review(actor, target, false);
    },
    async undo(actor: GovernanceActor, target: GovernanceCaseTarget) {
      return review(actor, target, true);
    },
    revokePending(guildId, authorId) { store.revokePending(guildId, authorId); },
    async listDrafts(actor: GovernanceActor, view?: DraftView) {
      return operator(actor) ? store.listDrafts(actor.guildId, view) : [];
    },
    async listIncidents(actor: GovernanceActor) {
      return operator(actor) ? store.listIncidents(actor.guildId) : [];
    },
  };
}
