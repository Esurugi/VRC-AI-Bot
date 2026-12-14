import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { GovernanceActor, GovernanceService } from '../../core/governance/governance.js';
import type { Clock, GuildId } from '../../shared/types.js';

const QUIET = { parse: [] as [], repliedUser: false };

export interface Phase2GovernanceUiHandler {
  canHandle(customId: string): boolean;
  handleModalTrigger(input: ButtonInteraction): Promise<boolean>;
  handleButton(input: ButtonInteraction): Promise<void>;
  handleModalSubmit(input: ModalSubmitInteraction): Promise<void>;
}

export interface Phase2GovernanceUiConfig {
  readonly guildId: GuildId;
  readonly maintenanceRoleIds: readonly string[];
  readonly draftTtlMs: number;
  readonly governance: GovernanceService;
  readonly clock: Clock;
}

export function buildPhase2OpsRow(): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId('p2:gov:drafts')
      .setLabel('保守下書きを確認')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('p2:gov:cases')
      .setLabel('審査記録・誤判定取消')
      .setStyle(ButtonStyle.Secondary),
  );
}

function buildNewDraftModal(): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('p2:gov:modal:draft')
    .setTitle('非公開保守下書きの登録')
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('draft_id')
          .setLabel('下書きID（半角英数字・ハイフン・下線 1〜32文字）')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(32)
          .setPlaceholder('例: draft-2026-01'),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder()
          .setCustomId('version')
          .setLabel('版番号（1以上の整数）')
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setValue('1'),
      ),
    );
}

function resolveTrustedActor(
  input: ButtonInteraction | ModalSubmitInteraction,
  guildId: GuildId,
  maintenanceRoleIds: readonly string[],
): GovernanceActor {
  const memberRoles = input.member?.roles;
  const matchedRoles = memberRoles
    ? maintenanceRoleIds.filter((roleId) =>
        Array.isArray(memberRoles) ? memberRoles.includes(roleId) : memberRoles.cache.has(roleId),
      )
    : [];
  return {
    guildId,
    userId: input.user.id,
    roles: matchedRoles,
    verified: input.inGuild() && input.guildId === guildId && !input.user.bot,
  };
}

function formatStageJa(stage: 'none' | 'warning' | 'human-review'): string {
  switch (stage) {
    case 'none':
      return '記録なし';
    case 'warning':
      return '注意段階';
    case 'human-review':
      return '人手審査待ち';
  }
}

function clampLabel(text: string): string {
  return text.length <= 80 ? text : text.slice(0, 79) + '…';
}

export function createPhase2GovernanceUiHandler(config: Phase2GovernanceUiConfig): Phase2GovernanceUiHandler {
  return {
    canHandle(customId: string): boolean {
      return customId.startsWith('p2:gov:');
    },

    async handleModalTrigger(input: ButtonInteraction): Promise<boolean> {
      if (input.customId !== 'p2:gov:draft_new') return false;
      const actor = resolveTrustedActor(input, config.guildId, config.maintenanceRoleIds);
      if (!actor.verified || actor.roles.length === 0) return false;
      await input.showModal(buildNewDraftModal());
      return true;
    },

    async handleModalSubmit(input: ModalSubmitInteraction): Promise<void> {
      const actor = resolveTrustedActor(input, config.guildId, config.maintenanceRoleIds);
      if (!actor.verified || actor.roles.length === 0) {
        await input.editReply({
          content: 'この操作は Phase 2 保守・審査ロールを持つ運営メンバーのみ実行できます。',
          allowedMentions: QUIET,
        });
        return;
      }
      if (input.customId !== 'p2:gov:modal:draft') {
        await input.editReply({ content: '未対応の入力フォームです。', allowedMentions: QUIET });
        return;
      }
      const draftId = input.fields.getTextInputValue('draft_id').trim();
      const version = Number(input.fields.getTextInputValue('version').trim());
      if (!Number.isSafeInteger(version) || version < 1) {
        await input.editReply({ content: '版番号は 1 以上の整数で入力してください。', allowedMentions: QUIET });
        return;
      }
      try {
        await config.governance.registerDraft({
          id: draftId,
          guildId: config.guildId,
          authorId: actor.userId,
          version,
          scope: 'private-draft',
          expiresAt: config.clock.now().getTime() + config.draftTtlMs,
        });
        await input.editReply({
          content:
            `**非公開保守下書きを登録しました**（非公開）\n・下書きID：\`${draftId}\` v${version}\n` +
            '・別の保守ロール保持者が `/ops` →「保守下書きを確認」から非公開承認を記録できます（自動コード実行・外部送信なし）。',
          allowedMentions: QUIET,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : '下書きを登録できませんでした。';
        await input.editReply({ content: `下書き登録エラー：${msg}`, allowedMentions: QUIET });
      }
    },

    async handleButton(input: ButtonInteraction): Promise<void> {
      const actor = resolveTrustedActor(input, config.guildId, config.maintenanceRoleIds);
      const isMaintainer = actor.verified && actor.roles.length > 0;
      if (!isMaintainer) {
        await input.editReply({
          content: 'この操作は Phase 2 保守・審査ロールを持つ運営メンバーのみ実行できます。',
          allowedMentions: QUIET,
        });
        return;
      }

      if (input.customId === 'p2:gov:drafts') {
        const drafts = await config.governance.listDrafts(actor);
        const createRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId('p2:gov:draft_new')
            .setLabel('新規保守下書きを登録')
            .setStyle(ButtonStyle.Primary),
        );
        if (drafts.length === 0) {
          await input.editReply({
            content:
              '**保守下書き一覧**（非公開・自分にのみ表示）\n現在、確認待ちの非公開保守下書きはありません。\n※通常 Bot からコード実行・Git・PR 作成・公開送信は行われません。',
            components: [createRow],
            allowedMentions: QUIET,
          });
          return;
        }
        const lines = [
          '**保守下書き一覧**（非公開・自分にのみ表示）',
          '※承認すると非公開の承認記録だけを DB に保存します（自動コード実行・外部送信なし）。',
        ];
        const rows: ActionRowBuilder<ButtonBuilder>[] = [createRow];
        for (const draft of drafts.slice(0, 4)) {
          const status = draft.approved ? `承認済み（承認者: <@${draft.approvedBy}>）` : '未承認';
          lines.push(`・\`${draft.id}\` v${draft.version}｜作成者: <@${draft.authorId}>｜状態: ${status}`);
          if (!draft.approved && rows.length < 5) {
            rows.push(
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                  .setCustomId(`p2:gov:approve:${draft.id}:${draft.version}`)
                  .setLabel(clampLabel(`下書き ${draft.id} v${draft.version} を非公開承認`))
                  .setStyle(ButtonStyle.Success)
                  .setDisabled(draft.authorId === actor.userId),
              ),
            );
          }
        }
        await input.editReply({ content: lines.join('\n'), components: rows, allowedMentions: QUIET });
        return;
      }

      if (input.customId.startsWith('p2:gov:approve:')) {
        const parts = input.customId.split(':');
        const draftId = parts[3] ?? '';
        const version = Number(parts[4] ?? '');
        if (!draftId || !Number.isSafeInteger(version) || version < 1 || parts.length !== 5) {
          await input.editReply({ content: '下書き承認ボタンの情報が不正です。', allowedMentions: QUIET });
          return;
        }
        const decision = await config.governance.approve(actor, {
          eventId: input.id,
          draftId,
          version,
          scope: 'private-draft',
        });
        await input.editReply({
          content: `**保守下書き承認結果**（非公開）\n・結果：${decision.message}`,
          allowedMentions: QUIET,
        });
        return;
      }

      if (input.customId === 'p2:gov:cases') {
        const incidents = await config.governance.listIncidents(actor);
        if (incidents.length === 0) {
          await input.editReply({
            content: '**審査記録・誤判定取消**（非公開・自分にのみ表示）\n現在、記録されている審査ケースはありません。',
            allowedMentions: QUIET,
          });
          return;
        }
        const lines = ['**審査記録・誤判定取消**（非公開・自分にのみ表示）'];
        const rows: ActionRowBuilder<ButtonBuilder>[] = [];
        for (const inc of incidents.slice(0, 5)) {
          const state = inc.reversed ? '取消済み' : '有効';
          lines.push(`・\`${inc.caseId}\`｜対象: <@${inc.userId}>｜状態: ${state}`);
          if (rows.length < 5) {
            rows.push(
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder()
                  .setCustomId(`p2:gov:inspect:${inc.caseId}:${inc.userId}`)
                  .setLabel(clampLabel(`${inc.caseId} を確認`))
                  .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                  .setCustomId(`p2:gov:undo:${inc.caseId}:${inc.userId}`)
                  .setLabel(clampLabel(`${inc.caseId} の誤判定を取消`))
                  .setStyle(ButtonStyle.Danger)
                  .setDisabled(inc.reversed || inc.userId === actor.userId),
              ),
            );
          }
        }
        await input.editReply({ content: lines.join('\n'), components: rows, allowedMentions: QUIET });
        return;
      }

      if (input.customId.startsWith('p2:gov:inspect:') || input.customId.startsWith('p2:gov:undo:')) {
        const parts = input.customId.split(':');
        const action = parts[2];
        const caseId = parts[3] ?? '';
        const userId = parts[4] ?? '';
        if (!caseId || !userId || parts.length !== 5) {
          await input.editReply({ content: '審査操作ボタンの情報が不正です。', allowedMentions: QUIET });
          return;
        }
        const target = { caseId, guildId: config.guildId, userId };
        const result =
          action === 'undo'
            ? await config.governance.undo(actor, target)
            : await config.governance.inspect(actor, target);
        const label = action === 'undo' ? '誤判定取消結果' : '審査記録確認結果';
        const lines = [`**${label}**（非公開）`, `・ケース：\`${caseId}\``, `・結果：${result.message}`];
        if (result.allowed) {
          lines.push(`・現在の段階：${formatStageJa(result.stage)}`);
        }
        await input.editReply({ content: lines.join('\n'), allowedMentions: QUIET });
        return;
      }

      await input.editReply({ content: '未対応の Phase 2 管理操作です。', allowedMentions: QUIET });
    },
  };
}
