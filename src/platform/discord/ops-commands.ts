import { SlashCommandBuilder, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';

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

export function buildOpsCommandManifest(): readonly RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [openCommand(), opsCommand()];
}
