import { OAuth2Scopes, PermissionFlagsBits, TextChannel } from 'discord.js';

import { ownerId } from '../config.ts';

import type {
  Channel,
  ChatInputCommandInteraction,
  Client,
  Message,
  PermissionResolvable,
  TextBasedChannel,
} from 'discord.js';

export function assertModerator(interaction: ChatInputCommandInteraction): void {
  const MODERATOR_PERMISSIONS: PermissionResolvable[] = [
    'Administrator',
    'ManageChannels',
    'KickMembers',
    'MoveMembers',
  ];
  const isOwner = ownerId !== undefined && interaction.user.id === ownerId;
  const isModerator =
    isOwner || MODERATOR_PERMISSIONS.some((p) => interaction.memberPermissions?.has(p) ?? false);
  if (!isModerator) throw new Error('You do not have permission to use this command');
}

export function assertTextChannel(
  channel: TextBasedChannel | null,
): asserts channel is TextChannel {
  if (!channel || !(channel instanceof TextChannel)) {
    throw new Error('Missing or invalid channel type');
  }
}

export const WORDLE_BOT_USER_ID = '1211781489931452447';

export function isScoreSummaryMessage(msg: Message): boolean {
  return (
    msg.author.id === WORDLE_BOT_USER_ID && msg.content.includes("Here are yesterday's results")
  );
}

export function canSendMessage(channel: Channel | null): boolean {
  if (!(channel instanceof TextChannel)) return false;
  const botMember = channel.guild.members.me;
  if (!botMember) return false;
  const permissions = channel.permissionsFor(botMember);
  return (
    permissions.has(PermissionFlagsBits.ViewChannel) &&
    permissions.has(PermissionFlagsBits.SendMessages) &&
    permissions.has(PermissionFlagsBits.ReadMessageHistory)
  );
}

export function generateInviteUrl(client: Client<true>): string {
  return client.generateInvite({
    scopes: [OAuth2Scopes.Bot, OAuth2Scopes.ApplicationsCommands],
    permissions: ['ViewChannel', 'ReadMessageHistory', 'SendMessages'],
  });
}

const ISO_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface ParsedUtcDate {
  normalized: string;
  startTimestamp: number;
  endTimestamp: number;
}

export function parseUtcDate(value: string, optionName = 'date'): ParsedUtcDate {
  const trimmed = value.trim();
  const match = ISO_DATE_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid ${optionName} "${value}". Use YYYY-MM-DD format (e.g. 2027-01-01).`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const startTimestamp = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const check = new Date(startTimestamp);

  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${value}" for ${optionName}.`);
  }

  const endTimestamp = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  return {
    normalized: trimmed,
    startTimestamp,
    endTimestamp,
  };
}

export function splitLinesIntoMessages(lines: string[], maxLength = 2000): string[] {
  const chunks: string[] = [];
  let current = '';

  for (const line of lines) {
    if (line.length > maxLength) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < line.length; i += maxLength) {
        chunks.push(line.slice(i, i + maxLength));
      }
    } else if (!current) {
      current = line;
    } else if (current.length + 1 + line.length <= maxLength) {
      current = `${current}\n${line}`;
    } else {
      chunks.push(current);
      current = line;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}
