// src/platform/discord/print-invite.ts
// CLI utility to print Discord bot invite URL
// Usage: pnpm discord:invite

import { config } from 'dotenv';
import { PermissionFlagsBits } from 'discord.js';
config();

const applicationId = process.env.DISCORD_APPLICATION_ID;
const permissions = (
  PermissionFlagsBits.ViewChannel |
  PermissionFlagsBits.SendMessages |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.EmbedLinks |
  PermissionFlagsBits.AttachFiles |
  PermissionFlagsBits.ReadMessageHistory |
  PermissionFlagsBits.MentionEveryone |
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageRoles
).toString();

if (!applicationId || applicationId === 'replace-me') {
  console.error('Error: DISCORD_APPLICATION_ID not set in .env');
  process.exit(1);
}

const inviteUrl = `https://discord.com/oauth2/authorize?client_id=${applicationId}&permissions=${permissions}&scope=bot%20applications.commands`;
console.log(inviteUrl);
