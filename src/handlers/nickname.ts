import { MessageFlags, userMention } from 'discord.js';

import {
  addNickname,
  deleteGuildStatSummaries,
  getAllUserNicknames,
  removeNickname,
} from '../data.ts';
import {
  assertModerator,
  buildContainerMessages,
  clearNegativeNicknameCache,
  WORDLE_GREEN_ACCENT,
} from './utils.ts';

import type { ChatInputCommandInteraction } from 'discord.js';
import type { Logger } from 'pino';

export interface UserNicknames {
  userId: string;
  nicknames: string[];
}

function normalizeNickname(raw: string): string {
  const normalized = raw.trim().replace(/^@/, '').trim();
  if (!normalized) {
    throw new Error('Nickname cannot be empty.');
  }
  return normalized;
}

export async function handleAddNickname(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId } = interaction;

  assertModerator(interaction);

  const user = interaction.options.getUser('user', true);
  const nickname = normalizeNickname(interaction.options.getString('nickname', true));

  logger.info({ nickname, userId: user.id }, 'Adding nickname');

  await addNickname(guildId, nickname, user.id);
  clearNegativeNicknameCache(guildId, nickname);
  await deleteGuildStatSummaries(guildId);

  await interaction.reply({
    content: `Linked nickname "${nickname}" to ${userMention(user.id)}.`,
    flags: MessageFlags.Ephemeral,
  });
}

export async function handleRemoveNickname(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId } = interaction;

  assertModerator(interaction);

  const nickname = normalizeNickname(interaction.options.getString('nickname', true));

  logger.info({ nickname }, 'Removing nickname');
  const removed = await removeNickname(guildId, nickname);
  if (removed) {
    clearNegativeNicknameCache(guildId, nickname);
    await deleteGuildStatSummaries(guildId);
    await interaction.reply({
      content: `Removed nickname "${nickname}".`,
      flags: MessageFlags.Ephemeral,
    });
  } else {
    await interaction.reply({
      content: `Nickname "${nickname}" not found.`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

function formatUserNicknames(userNicknames: UserNicknames): string {
  const { userId, nicknames } = userNicknames;
  const formatted = nicknames.map((n) => `\`${n}\``).join(', ');
  return `${userMention(userId)}: ${formatted}`;
}

export async function handleListNicknames(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId } = interaction;

  logger.info('Listing nicknames');

  const startTokenUser = interaction.options.getUser('start-token', false);

  const userNicknames = await getAllUserNicknames(guildId, startTokenUser?.id);
  if (userNicknames.length === 0) {
    await interaction.reply({
      content: 'No nicknames stored for this guild.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const lines = userNicknames.map((entry) => formatUserNicknames(entry));
  const [firstContainer, ...overflowContainers] = buildContainerMessages(
    [{ lines: ['### Linked nicknames:'] }, { lines, dividerBefore: true }],
    WORDLE_GREEN_ACCENT,
  );

  if (!firstContainer) {
    throw new Error('No nicknames to display.');
  }

  await interaction.reply({
    components: [firstContainer],
    flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
  });

  /* eslint-disable no-await-in-loop */
  for (const container of overflowContainers) {
    await interaction.followUp({
      components: [container],
      flags: [MessageFlags.IsComponentsV2, MessageFlags.Ephemeral],
    });
  }
  /* eslint-enable no-await-in-loop */
}
