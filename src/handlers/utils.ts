import {
  ContainerBuilder,
  OAuth2Scopes,
  PermissionFlagsBits,
  SeparatorBuilder,
  SeparatorSpacingSize,
  TextChannel,
  TextDisplayBuilder,
} from 'discord.js';

import { ownerId } from '../config.ts';

import type {
  Channel,
  ChatInputCommandInteraction,
  Client,
  Message,
  PermissionResolvable,
  TextBasedChannel,
} from 'discord.js';

export const WORDLE_GREEN_ACCENT = 0x538d4e;
export const WORDLE_GOLD_ACCENT = 0xb59f3b;
export const MAX_COMPONENTS_V2_TEXT_LENGTH = 4000;

const MAX_COMPONENTS_PER_CONTAINER = 39;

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

const ISO_DATE_REGEX = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;

export interface ParsedUtcDate {
  normalized: string;
  startTimestamp: number;
  endTimestamp: number;
}

export function parseUtcDate(value: string, optionName = 'date'): ParsedUtcDate {
  const trimmed = value.trim();
  const match = ISO_DATE_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid ${optionName} "${value}". Use YYYY-MM-DD format (e.g. 2027-01-02).`);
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

  const normalized = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const endTimestamp = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  return {
    normalized,
    startTimestamp,
    endTimestamp,
  };
}

export interface MessageSection {
  lines: string[];
  dividerBefore?: boolean;
}

export function buildContainerMessages(
  sections: MessageSection[],
  accentColor?: number,
  maxChars = MAX_COMPONENTS_V2_TEXT_LENGTH,
): ContainerBuilder[] {
  interface Block {
    sectionIndex: number;
    dividerBefore: boolean;
    lines: string[];
  }

  const containers: ContainerBuilder[] = [];
  let currentBlocks: Block[] = [];
  let currentCharCount = 0;
  let currentComponentCount = 0;

  const flush = () => {
    if (currentBlocks.length === 0) return;
    const container = new ContainerBuilder();
    if (accentColor !== undefined) {
      container.setAccentColor(accentColor);
    }
    for (const [index, block] of currentBlocks.entries()) {
      if (index > 0 && block.dividerBefore) {
        container.addSeparatorComponents(
          new SeparatorBuilder().setDivider(true).setSpacing(SeparatorSpacingSize.Small),
        );
      }
      container.addTextDisplayComponents(
        new TextDisplayBuilder().setContent(block.lines.join('\n')),
      );
    }
    containers.push(container);
    currentBlocks = [];
    currentCharCount = 0;
    currentComponentCount = 0;
  };

  for (const [sectionIndex, section] of sections.entries()) {
    const nonEmptyLines = section.lines.filter((line) => line.length > 0);
    if (nonEmptyLines.length > 0) {
      // Keep a section heading attached to at least its first item when starting on a non-empty card
      if (currentBlocks.length > 0 && nonEmptyLines.length >= 2) {
        const firstLine = nonEmptyLines[0] ?? '';
        const secondLine = nonEmptyLines[1] ?? '';
        const minSectionChars = firstLine.length + 1 + secondLine.length;
        const neededComponents = section.dividerBefore ? 2 : 1;
        if (
          minSectionChars <= maxChars &&
          (currentCharCount + minSectionChars > maxChars ||
            currentComponentCount + neededComponents > MAX_COMPONENTS_PER_CONTAINER)
        ) {
          flush();
        }
      }

      for (const rawLine of nonEmptyLines) {
        const pieces: string[] = [];
        if (rawLine.length > maxChars) {
          for (let i = 0; i < rawLine.length; i += maxChars) {
            pieces.push(rawLine.slice(i, i + maxChars));
          }
        } else {
          pieces.push(rawLine);
        }

        for (const piece of pieces) {
          const lastBlock = currentBlocks.at(-1);
          const isContinuingSection = lastBlock?.sectionIndex === sectionIndex;

          if (isContinuingSection && lastBlock) {
            const addedChars = 1 + piece.length;
            if (currentCharCount + addedChars <= maxChars) {
              lastBlock.lines.push(piece);
              currentCharCount += addedChars;
            } else {
              flush();
              currentBlocks.push({
                sectionIndex,
                dividerBefore: false,
                lines: [piece],
              });
              currentCharCount = piece.length;
              currentComponentCount = 1;
            }
          } else {
            const needsDivider = currentBlocks.length > 0 && Boolean(section.dividerBefore);
            const addedComponents = needsDivider ? 2 : 1;
            if (
              currentBlocks.length > 0 &&
              (currentCharCount + piece.length > maxChars ||
                currentComponentCount + addedComponents > MAX_COMPONENTS_PER_CONTAINER)
            ) {
              flush();
            }
            const dividerAfterFlush = currentBlocks.length > 0 && Boolean(section.dividerBefore);
            currentBlocks.push({
              sectionIndex,
              dividerBefore: dividerAfterFlush,
              lines: [piece],
            });
            currentCharCount += piece.length;
            currentComponentCount += dividerAfterFlush ? 2 : 1;
          }
        }
      }
    }
  }

  flush();
  return containers;
}

const NEGATIVE_NICKNAME_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const unresolvedNicknameCache = new Map<string, number>();

function negativeNicknameKey(guildId: string, nickname: string): string {
  return `${guildId}:${nickname}`;
}

export function isNicknameNegativeCached(guildId: string, nickname: string): boolean {
  const key = negativeNicknameKey(guildId, nickname);
  const expiresAt = unresolvedNicknameCache.get(key);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    unresolvedNicknameCache.delete(key);
    return false;
  }
  return true;
}

export function markNicknameUnresolved(guildId: string, nickname: string): void {
  unresolvedNicknameCache.set(
    negativeNicknameKey(guildId, nickname),
    Date.now() + NEGATIVE_NICKNAME_CACHE_TTL_MS,
  );
}

export function clearNegativeNicknameCache(guildId: string, nickname?: string): void {
  if (nickname !== undefined) {
    unresolvedNicknameCache.delete(negativeNicknameKey(guildId, nickname));
    return;
  }
  const prefix = `${guildId}:`;
  for (const key of unresolvedNicknameCache.keys()) {
    if (key.startsWith(prefix)) {
      unresolvedNicknameCache.delete(key);
    }
  }
}
