import { MessageFlags, userMention } from 'discord.js';

import {
  clearChannelCache,
  deleteLatestStatSummary,
  getChannelSettings,
  setChannelSettings,
  withChannelLock,
} from '../data.ts';
import {
  assertModerator,
  buildContainerMessages,
  clearNegativeNicknameCache,
  parseUtcDate,
  WORDLE_GREEN_ACCENT,
} from './utils.ts';

import type { ChatInputCommandInteraction } from 'discord.js';
import type { Logger } from 'pino';

import type { SortMode } from './stats.ts';

export async function handleShowSettings(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId } = interaction;

  assertModerator(interaction);

  logger.info('Showing channel settings');

  const settings = await getChannelSettings(guildId, channelId);

  const settingsLines: string[] = [
    '### Current settings for this channel:',
    `- Fail score: ${settings?.failScore ?? 'unset'}`,
    `- Sort mode: ${settings?.sortMode ?? 'unset'}`,
    `- Minimum plays: ${settings?.minPlays ?? 'unset'}`,
    `- Start date (UTC): ${settings?.startDate ?? 'unset'}`,
  ];

  const blockedLines: string[] = ['### Blocked players:'];
  if (settings?.playerBlocklist?.length) {
    for (const userId of settings.playerBlocklist) {
      blockedLines.push(`- ${userMention(userId)}`);
    }
  } else {
    blockedLines.push('- none');
  }

  const [firstContainer, ...overflowContainers] = buildContainerMessages(
    [{ lines: settingsLines }, { lines: blockedLines, dividerBefore: true }],
    WORDLE_GREEN_ACCENT,
  );

  if (!firstContainer) {
    throw new Error('No settings content to display.');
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

export async function handleSetSettings(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId } = interaction;

  assertModerator(interaction);

  const failScore = interaction.options.getInteger('fail-score', false) ?? undefined;
  const sortMode =
    (interaction.options.getString('sort-mode', false) as SortMode | null) ?? undefined;
  const minPlays = interaction.options.getInteger('min-plays', false) ?? undefined;
  const rawStartDate = interaction.options.getString('start-date', false) ?? undefined;
  const startDate =
    rawStartDate === undefined ? undefined : parseUtcDate(rawStartDate, 'start-date').normalized;

  if (
    failScore === undefined &&
    sortMode === undefined &&
    minPlays === undefined &&
    startDate === undefined
  ) {
    await interaction.reply({
      content: 'No settings provided to set.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  await withChannelLock(guildId, channelId, async () => {
    const oldSettings = await getChannelSettings(guildId, channelId);

    const newSettings = {
      ...oldSettings,
      guildId,
      channelId,
    };

    // Don't overwrite existing settings with undefined values
    if (failScore !== undefined) newSettings.failScore = failScore;
    if (sortMode !== undefined) newSettings.sortMode = sortMode;
    if (minPlays !== undefined) newSettings.minPlays = minPlays;
    if (startDate !== undefined) newSettings.startDate = startDate;

    logger.info({ newSettings }, 'Setting channel settings');
    await setChannelSettings(newSettings);

    const statsInvalidated =
      (failScore !== undefined && failScore !== oldSettings?.failScore) ||
      (minPlays !== undefined && minPlays !== oldSettings?.minPlays) ||
      (startDate !== undefined && startDate !== oldSettings?.startDate);

    if (statsInvalidated) {
      await deleteLatestStatSummary(guildId, channelId);
    }
  });

  await interaction.editReply({
    content: 'Updated channel settings successfully.',
  });
}

export async function handleUnsetSettings(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId } = interaction;

  assertModerator(interaction);

  const subCommand = interaction.options.getSubcommand();

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const replyContent = await withChannelLock(guildId, channelId, async () => {
    const settings = await getChannelSettings(guildId, channelId);

    if (!settings) {
      return 'No settings are set for this channel.';
    }

    let statsInvalidated = false;
    if (subCommand === 'fail-score') {
      statsInvalidated = settings.failScore !== undefined;
      settings.failScore = undefined;
    } else if (subCommand === 'sort-mode') {
      settings.sortMode = undefined;
    } else if (subCommand === 'min-plays') {
      statsInvalidated = settings.minPlays !== undefined;
      settings.minPlays = undefined;
    } else if (subCommand === 'start-date') {
      statsInvalidated = settings.startDate !== undefined;
      settings.startDate = undefined;
    }

    logger.info({ settings }, 'Unsetting channel setting');
    await setChannelSettings(settings);

    if (statsInvalidated) {
      await deleteLatestStatSummary(guildId, channelId);
    }

    return `Reset ${subCommand} setting to application default.`;
  });

  await interaction.editReply({
    content: replyContent,
  });
}

export async function handleBlocklist(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId } = interaction;

  assertModerator(interaction);

  const subCommand = interaction.options.getSubcommand();
  const user = interaction.options.getUser('user', true);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const replyContent = await withChannelLock(guildId, channelId, async () => {
    const oldSettings = await getChannelSettings(guildId, channelId);
    let playerBlocklist = [...(oldSettings?.playerBlocklist ?? [])];

    if (subCommand === 'add') {
      if (playerBlocklist.includes(user.id)) {
        return `${userMention(user.id)} is already in the blocklist.`;
      }
      playerBlocklist.push(user.id);
    } else if (subCommand === 'remove') {
      const oldLength = playerBlocklist.length;
      playerBlocklist = playerBlocklist.filter((id) => id !== user.id);
      if (playerBlocklist.length === oldLength) {
        return `${userMention(user.id)} is not in the blocklist.`;
      }
    }

    const newSettings = {
      ...oldSettings,
      guildId,
      channelId,
      playerBlocklist,
    };
    logger.info({ newSettings }, 'Updating user blocklist');
    await setChannelSettings(newSettings);
    await deleteLatestStatSummary(guildId, channelId);

    return subCommand === 'add'
      ? `${userMention(user.id)} has been added to the blocklist.`
      : `${userMention(user.id)} has been removed from the blocklist.`;
  });

  await interaction.editReply({ content: replyContent });
}

export async function handleClearCache(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId } = interaction;

  assertModerator(interaction);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  logger.info({ channelId }, 'Clearing channel cache');
  const { deletedResultsCount } = await withChannelLock(guildId, channelId, async () => {
    clearNegativeNicknameCache(guildId);
    return clearChannelCache(guildId, channelId);
  });

  await interaction.editReply({
    content: `Cleared cache for this channel (removed ${deletedResultsCount} cached game result${deletedResultsCount === 1 ? '' : 's'}). Channel settings and linked nicknames were preserved.`,
  });
}
