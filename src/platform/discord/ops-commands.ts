import { SlashCommandBuilder, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';

export const WORKFLOW_SWITCH_COMMAND_NAME = 'workflow-switch' as const;
export const WORKFLOW_SWITCH_OPTION_MESSAGE = 'message' as const;
export const WORKFLOW_SWITCH_OPTION_MODE = 'mode' as const;

export function openCommand(): RESTPostAPIChatInputApplicationCommandsJSONBody {
  return new SlashCommandBuilder()
    .setName('open')
    .setDescription('【運営】AI集会の開場告知をDiscordへ即時投稿する')
    .toJSON();
}

export function opsCommand(): RESTPostAPIChatInputApplicationCommandsJSONBody {
  return new SlashCommandBuilder()
    .setName('ops')
    .setDescription('【運営】運営メニューを表示する（自分にだけ見えます）')
    .toJSON();
}

export function workflowSwitchCommand(): RESTPostAPIChatInputApplicationCommandsJSONBody {
  return new SlashCommandBuilder()
    .setName(WORKFLOW_SWITCH_COMMAND_NAME)
    .setDescription('質問の回答方式（解説／調査）を切り替える')
    .addStringOption((opt) =>
      opt
        .setName(WORKFLOW_SWITCH_OPTION_MESSAGE)
        .setDescription('切り替えたい元の質問メッセージID')
        .setRequired(true),
    )
    .addStringOption((opt) =>
      opt
        .setName(WORKFLOW_SWITCH_OPTION_MODE)
        .setDescription('切り替え先の処理方式')
        .setRequired(true)
        .addChoices(
          { name: '解説（わかりやすく説明）', value: 'explain' },
          { name: '調査（根拠付きで深掘り）', value: 'research' },
        ),
    )
    .toJSON();
}

export function buildOpsCommandManifest(): readonly RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [openCommand(), opsCommand()];
}

export function buildPhase2CommandManifest(): readonly RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [...buildOpsCommandManifest(), workflowSwitchCommand()];
}
