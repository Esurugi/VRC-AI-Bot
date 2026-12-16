import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { validateRustXngEndpoint } from '../shared/url-validation.js';

const id = z.string().regex(/^[1-9][0-9]{16,19}$/);
const positive = z.number().int().positive();
const ids = z.array(id).min(1).refine((values) => new Set(values).size === values.length);

const rustxngEndpointSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((v) => validateRustXngEndpoint(v).ok, { message: 'Invalid RustXNG endpoint' });

const schema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('off') }).strict(),
  z
    .object({
      mode: z.literal('phase2'),
      guildId: id,
      chatSearch: z
        .object({
          channelIds: ids,
          shadowOnly: z.boolean(),
          decisionProvider: z.enum(['off', 'mock', 'jev', 'openrouter_free']),
          cooldownMs: positive.max(3_600_000),
          deadlineMs: positive.max(30_000),
          ftsMaxAgeMs: positive.max(365 * 24 * 60 * 60 * 1000),
          nonMentionDailyCap: z.number().int().min(0).max(50),
          jevMonthlyBudgetUsd: z.number().min(0).max(20),
          rustxngEndpoint: rustxngEndpointSchema.optional(),
        })
        .strict(),
      maintenance: z
        .object({
          roleIds: ids,
          draftTtlMs: positive.max(7 * 24 * 60 * 60 * 1000),
        })
        .strict(),
      moderation: z
        .object({
          reviewThreshold: positive.max(100),
          action: z.literal('human_review_only'),
        })
        .strict(),
      retry: z
        .object({
          delaysMs: z.array(positive.max(7 * 24 * 60 * 60 * 1000)).max(8),
          timeoutMs: positive.max(600_000),
        })
        .strict(),
    })
    .strict(),
]);

export type Phase2Settings = z.infer<typeof schema>;
export type EnabledPhase2Settings = Extract<Phase2Settings, { mode: 'phase2' }>;
export type Phase2SettingsCheck =
  | { status: 'off' }
  | { status: 'ready'; settings: EnabledPhase2Settings }
  | { status: 'invalid'; fields: string[] };

const SAFE_TOP_FIELDS = [
  'mode',
  'guildId',
  'chatSearch',
  'maintenance',
  'moderation',
  'retry',
] as const;

/** Do not log raw input, or enable Phase 2 on an invalid result. */
export function parsePhase2Settings(raw: unknown, trustedGuildId: string): Phase2SettingsCheck {
  if (raw === undefined) return { status: 'off' };
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: 'invalid',
      fields: [
        ...new Set(
          parsed.error.issues.map((issue) => {
            const top = issue.path[0];
            return typeof top === 'string' && (SAFE_TOP_FIELDS as readonly string[]).includes(top)
              ? top
              : 'settings';
          }),
        ),
      ],
    };
  }
  if (parsed.data.mode === 'off') return { status: 'off' };
  if (parsed.data.guildId !== trustedGuildId) return { status: 'invalid', fields: ['guildId'] };
  if (parsed.data.maintenance.roleIds.includes(trustedGuildId)) {
    return { status: 'invalid', fields: ['maintenance'] };
  }
  return { status: 'ready', settings: parsed.data };
}

export function loadPhase2SettingsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  trustedGuildId: string,
  readJson: (path: string) => unknown = (p) => JSON.parse(readFileSync(p, 'utf8')),
): Phase2SettingsCheck {
  const configPath = env.BOT_PHASE2_CONFIG_PATH?.trim();
  if (!configPath) return { status: 'off' };
  let raw: unknown;
  try {
    raw = readJson(configPath);
  } catch {
    return { status: 'invalid', fields: ['configFile'] };
  }
  return parsePhase2Settings(raw, trustedGuildId);
}

export function formatPhase2InvalidReason(fields: readonly string[]): string {
  const safe = fields.length > 0 ? fields.join(', ') : 'settings';
  return `Phase 2 設定の検証に失敗したため Phase 2 を無効化しました（対象項目: ${safe}）`;
}
