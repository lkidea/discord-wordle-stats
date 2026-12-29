import stdev from '@stdlib/stats-base-stdev';
import {
  channelMention,
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  TextChannel,
  userMention,
} from 'discord.js';

import { isDev, onlyCache } from '../config.ts';
import {
  addNicknames,
  addResults,
  getAllNicknamesIn,
  getChannelSettings,
  getLastMessageId,
  getLatestStatSummary,
  getResults,
  getUserIdsFromNicknames,
  setLastMessageId,
  setLatestStatSummary,
  withChannelLock,
} from '../data.ts';
import {
  assertTextChannel,
  canSendMessage,
  isScoreSummaryMessage,
  parseUtcDate,
  splitLinesIntoMessages,
} from './utils.ts';

import type {
  ChannelType,
  ChatInputCommandInteraction,
  FetchMessagesOptions,
  GuildTextBasedChannel,
  Message,
} from 'discord.js';
import type { Logger } from 'pino';

import type { NicknameEntry, ResultDoc, UserStats, Winner } from '../data.ts';
import type { ParsedUtcDate } from './utils.ts';

// Points assigned for a failed Wordle attempt (X)
const DEFAULT_FAIL_SCORE = 7;

const DEFAULT_MIN_PLAYS = 0;

const DEFAULT_MIN_DATE_TIMESTAMP = Date.UTC(2025, 4, 1);

const MEMBER_FETCH_CONCURRENCY = 5;

export type SortMode = 'average' | 'confidence';

/**
 * parse lines like: "👑 3/6: @nobody" or "4/6: @whatever @whatsup"
 */
function parseWinners(content: string): Winner[] {
  const lines = content.split(/\r?\n/);

  return lines.flatMap((line) => {
    const scoreLineMatch = /^(?:\s*👑\s*)?(\d+|X)\/6:\s*(.+)$/.exec(line);
    if (!scoreLineMatch) return [];
    const scoreStr = scoreLineMatch[1];
    const score: number | 'X' = scoreStr === 'X' ? 'X' : Number(scoreStr);
    const playerList = scoreLineMatch[2];

    if (!playerList) return [];

    // collect mention tokens that appear in this line (they include ids)
    const mentionRegex = /<@!?(\d+)>/g;
    const rawMentionList = Array.from(playerList.matchAll(mentionRegex), (m) => m[1]);
    const mentionList = rawMentionList.filter((id): id is string => !!id);
    const lineWinners: Winner[] = mentionList.map((id) => ({ id, score }));

    // Remove raw mention tokens (<@...>) from list so they don't interfere
    const remaining = (playerList ?? '').replaceAll(/<@!?\d+>/g, '').trim();

    // Extract substrings that start with '@' up to the next '@' (allow spaces)
    const atGapRegex = /@([^@]+)/g;
    const rawNicknameList = Array.from(remaining.matchAll(atGapRegex), (m) => m[1]);
    const nicknameList = rawNicknameList.filter((id): id is string => !!id);
    lineWinners.push(
      ...nicknameList
        .map((n) => n.trim())
        .filter(Boolean)
        .map((nickname) => ({ nickname, score })),
    );
    return lineWinners;
  });
}

function maxSnowflake(a: string, b: string): string {
  return BigInt(a) > BigInt(b) ? a : b;
}

interface SaveHistoricalResultsInput {
  logger: Logger;
  ignoreCache: boolean;
  fetchStartTimestamp?: number;
  guildId: string;
  channel: GuildTextBasedChannel;
}

async function saveHistoricalResults(input: SaveHistoricalResultsInput) {
  const { logger, ignoreCache, fetchStartTimestamp, guildId, channel } = input;
  const channelId = channel.id;
  logger.info(
    { ignoreCache, fetchStartTimestamp, channelId },
    'Parsing historical results',
  );

  let lastMessageId = onlyCache ? undefined : await getLastMessageId(guildId, channelId);
  const hasExistingCache = !!lastMessageId;

  // Only restrict reverse-chronological scans to fetchStartTimestamp when a full cache already
  // exists. On an empty cache, always backfill to at least DEFAULT_MIN_DATE_TIMESTAMP so all-time
  // queries are never silently incomplete.
  const minDateTimestamp =
    ignoreCache && hasExistingCache
      ? (fetchStartTimestamp ?? DEFAULT_MIN_DATE_TIMESTAMP)
      : Math.min(DEFAULT_MIN_DATE_TIMESTAMP, fetchStartTimestamp ?? DEFAULT_MIN_DATE_TIMESTAMP);

  let lastProcessedMessage: string | undefined;
  let processedMessagesCount = 0;
  let continueFetchingMessages = true;

  /**
   * If ignoreCache is false and we have a lastMessage, process the message history chronologically until we run out of new messages.
   * Else, process the message history in reverse chronological order until minDateTimestamp.
   */
  const fetchChronologically = !ignoreCache && hasExistingCache;

  logger.debug({ lastMessageId, fetchChronologically }, 'Fetching message history');

  if (!onlyCache) {
    const BATCH_SIZE = 100;
    /* eslint-disable no-await-in-loop */
    while (continueFetchingMessages) {
      const fetchOptions: FetchMessagesOptions = {
        limit: BATCH_SIZE,
      };
      if (fetchChronologically && lastMessageId) {
        fetchOptions.after = lastMessageId;
      } else {
        fetchOptions.before = lastProcessedMessage;
      }

      logger.trace({ fetchOptions }, 'Fetching message batch');
      const messageBatch = await channel.messages.fetch(fetchOptions);
      logger.trace({ messageCount: messageBatch.size }, 'Fetched message batch');
      if (messageBatch.size < BATCH_SIZE) {
        continueFetchingMessages = false;
      }

      const newResults: Omit<ResultDoc, 'type'>[] = [];
      for (const msg of messageBatch.values()) {
        lastMessageId = lastMessageId ? maxSnowflake(msg.id, lastMessageId) : msg.id;
        lastProcessedMessage = msg.id;

        // when processing reverse-chronological, stop when we reach the min timestamp
        if (!fetchChronologically && msg.createdTimestamp < minDateTimestamp) {
          continueFetchingMessages = false;
          break;
        }
        const { content } = msg;

        if (isScoreSummaryMessage(msg)) {
          const winners = parseWinners(content);

          newResults.push({
            guildId,
            channelId,
            timestamp: msg.createdTimestamp,
            content,
            winners,
            messageId: msg.id,
          });

          processedMessagesCount += 1;
        }
      }
      await addResults(newResults);
    }
    /* eslint-enable no-await-in-loop */
    if (lastMessageId) {
      logger.debug({ channelId, lastMessageId }, 'Updating last processed message ID');
      await setLastMessageId(guildId, channelId, lastMessageId);
    }

    logger.debug({ channelId, processedMessagesCount }, 'Processed new Wordle results');
  }
}

function filterResultsByDateRange(
  results: ResultDoc[],
  startTimestamp?: number,
  endTimestamp?: number,
): ResultDoc[] {
  return results.filter((result) => {
    if (startTimestamp !== undefined && result.timestamp < startTimestamp) return false;
    if (endTimestamp !== undefined && result.timestamp > endTimestamp) return false;
    return true;
  });
}

function formatDateRangeLabel(
  startDate?: ParsedUtcDate,
  endDate?: ParsedUtcDate,
): string | undefined {
  if (startDate && endDate) return `${startDate.normalized} to ${endDate.normalized}`;
  if (startDate) return `from ${startDate.normalized}`;
  if (endDate) return `until ${endDate.normalized}`;
  return undefined;
}

function getLatestResult(results: ResultDoc[]): ResultDoc {
  let latestResult: ResultDoc | undefined;
  for (const result of results) {
    if (!latestResult || result.timestamp > latestResult.timestamp) {
      latestResult = result;
    }
  }
  if (!latestResult) throw new Error('No Wordle results available to parse.');
  return latestResult;
}

function sortUserStats(userStats: UserStats[], sortMode: SortMode): UserStats[] {
  // Sort by score ascending, then count descending for ties
  if (sortMode === 'average') {
    return userStats.toSorted((a, b) => a.average - b.average || b.count - a.count);
  }
  return userStats.toSorted((a, b) => a.upperBound - b.upperBound || b.count - a.count);
}

async function matchNicknames(
  results: ResultDoc[],
  guildId: string,
  channel: TextChannel,
): Promise<string[]> {
  const allResultNicknames = new Set<string>();
  for (const result of results) {
    const winners = result.winners ?? [];
    for (const w of winners) {
      if ('nickname' in w) {
        allResultNicknames.add(w.nickname);
      }
    }
  }

  const storedNicknames = await getAllNicknamesIn(guildId, allResultNicknames);
  const unmatchedNicknames = allResultNicknames.difference(storedNicknames);

  if (unmatchedNicknames.size === 0) {
    return [];
  }

  const unmatchedList = [...unmatchedNicknames];
  const matchResults: Array<{ newNicknameEntry?: NicknameEntry; unresolvedNickname?: string }> = [];

  /* eslint-disable no-await-in-loop */
  for (let i = 0; i < unmatchedList.length; i += MEMBER_FETCH_CONCURRENCY) {
    const batch = unmatchedList.slice(i, i + MEMBER_FETCH_CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (nickname) => {
        // Try cached members first
        let matchedMember = channel.members.find(
          (member) => member.nickname === nickname || member.displayName === nickname,
        );
        if (matchedMember) return { newNicknameEntry: { nickname, userId: matchedMember.id } };

        // Then query guild members
        const queryResults = await channel.guild.members.fetch({ query: nickname, limit: 10 });
        matchedMember = queryResults.find(
          (member) => member.nickname === nickname || member.displayName === nickname,
        );
        if (matchedMember) return { newNicknameEntry: { nickname, userId: matchedMember.id } };

        // No match found
        return { unresolvedNickname: nickname };
      }),
    );
    matchResults.push(...batchResults);
  }
  /* eslint-enable no-await-in-loop */

  const newNicknameEntries = matchResults
    .map((res) => res.newNicknameEntry)
    .filter((e): e is NicknameEntry => !!e);
  await addNicknames(guildId, newNicknameEntries);

  return matchResults.map((match) => match.unresolvedNickname).filter((n): n is string => !!n);
}

async function calculateAverageScores(
  results: ResultDoc[],
  guildId: string,
  failScore: number,
  minPlays: number,
  playerBlocklist: string[],
): Promise<UserStats[]> {
  const tempUserStats = new Map<
    string,
    { sum: number; count: number; failCount: number; isNickname: boolean; scores: number[] }
  >();

  const unresolvedNicknames = new Set<string>();
  for (const result of results) {
    for (const winner of result.winners) {
      if ('nickname' in winner) {
        unresolvedNicknames.add(winner.nickname);
      }
    }
  }

  const nicknameToUserId = await getUserIdsFromNicknames(guildId, [...unresolvedNicknames]);

  for (const result of results) {
    for (const winner of result.winners) {
      let userId: string | undefined;
      let isNickname = false;
      if ('id' in winner) {
        userId = winner.id;
      } else if ('nickname' in winner) {
        const resolvedUserId = nicknameToUserId.get(winner.nickname);
        isNickname = !resolvedUserId;
        userId = resolvedUserId ?? winner.nickname;
      }
      if (userId) {
        const score = winner.score === 'X' ? failScore : winner.score;
        const entry = tempUserStats.get(userId) ?? {
          sum: 0,
          count: 0,
          failCount: 0,
          isNickname,
          scores: [],
        };
        entry.sum += score;
        entry.count += 1;
        entry.failCount += winner.score === 'X' ? 1 : 0;
        entry.scores.push(score);
        tempUserStats.set(userId, entry);
      }
    }
  }

  const maxPossibleScore = Math.max(6, failScore);

  const userStats = tempUserStats
    .entries()
    .filter(([userId, v]) => v.count >= minPlays && !playerBlocklist.includes(userId))
    .map(([userId, v]): UserStats => {
      const average = v.sum / v.count;
      let scoreStdev = stdev(v.scores.length, 1, v.scores, 1);
      if (Number.isNaN(scoreStdev)) {
        scoreStdev = 2; // Realistic fallback for Wordle, can be fine-tuned.
      }
      const upperBound = Math.min(
        average + 1.96 * (scoreStdev / Math.sqrt(v.count)),
        maxPossibleScore,
      ); // 95% upper bound

      return {
        sum: v.sum,
        count: v.count,
        failCount: v.failCount,
        average,
        upperBound,
        userIdOrNickname: userId,
        isNickname: v.isNickname,
      };
    });

  return [...userStats];
}

function renderRank(rank: number): string {
  if (rank === 1) return '# 🥇';
  if (rank === 2) return '## 🥈';
  if (rank === 3) return '### 🥉';
  return `#**${rank.toFixed(0)}:**`;
}

async function runStats(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
  maxPlayers?: number,
): Promise<void> {
  const { guildId } = interaction;

  // get the configured channel from the command
  const channel =
    interaction.options.getChannel<ChannelType.GuildText>('wordle-channel', false) ??
    interaction.channel;

  assertTextChannel(channel);
  const channelId = channel.id;

  if (channelId !== interaction.channelId) {
    const member =
      interaction.member instanceof GuildMember
        ? interaction.member
        : await channel.guild.members.fetch(interaction.user.id);
    if (!channel.permissionsFor(member).has(PermissionFlagsBits.ViewChannel)) {
      throw new Error('You do not have permission to view that channel.');
    }
  }

  const ignoreCache = interaction.options.getBoolean('ignore-cache', false) ?? false;
  const allTime = interaction.options.getBoolean('all-time', false) ?? false;
  const rawStartDate = interaction.options.getString('start-date', false) ?? undefined;
  const rawEndDate = interaction.options.getString('end-date', false) ?? undefined;

  if (allTime && (rawStartDate !== undefined || rawEndDate !== undefined)) {
    throw new Error('Cannot combine all-time with start-date or end-date.');
  }

  const parsedOptionStart =
    rawStartDate === undefined ? undefined : parseUtcDate(rawStartDate, 'start-date');
  const parsedOptionEnd =
    rawEndDate === undefined ? undefined : parseUtcDate(rawEndDate, 'end-date');

  const channelSettings = await getChannelSettings(guildId, channelId);

  const parsedChannelStart = channelSettings?.startDate
    ? parseUtcDate(channelSettings.startDate, 'start-date')
    : undefined;

  const effectiveStartDate = allTime ? undefined : (parsedOptionStart ?? parsedChannelStart);
  const effectiveEndDate = allTime ? undefined : parsedOptionEnd;

  if (
    effectiveStartDate &&
    effectiveEndDate &&
    effectiveStartDate.startTimestamp > effectiveEndDate.endTimestamp
  ) {
    if (parsedOptionStart) {
      throw new Error(
        `end-date (${effectiveEndDate.normalized}) cannot be before start-date (${effectiveStartDate.normalized}).`,
      );
    }
    throw new Error(
      `end-date (${effectiveEndDate.normalized}) is before this channel's configured start-date (${effectiveStartDate.normalized}). Pass an earlier start-date (e.g. 2025-05-01) to query an earlier range.`,
    );
  }

  const optionFailScore = interaction.options.getInteger('fail-score', false) ?? undefined;
  const optionSortMode =
    (interaction.options.getString('sort-mode', false) as SortMode | null) ?? undefined;
  const optionMinPlays = interaction.options.getInteger('min-plays', false) ?? undefined;

  const failScore = optionFailScore ?? channelSettings?.failScore ?? DEFAULT_FAIL_SCORE;
  const sortMode: SortMode = optionSortMode ?? channelSettings?.sortMode ?? 'confidence';
  const minPlays = optionMinPlays ?? channelSettings?.minPlays ?? DEFAULT_MIN_PLAYS;
  const playerBlocklist = channelSettings?.playerBlocklist ?? [];

  await interaction.deferReply({
    flags: isDev ? MessageFlags.Ephemeral : undefined,
  });

  const statsData = await withChannelLock(guildId, channelId, async () => {
    await saveHistoricalResults({
      logger,
      ignoreCache,
      fetchStartTimestamp: parsedOptionStart?.startTimestamp,
      guildId,
      channel,
    });

    const allResults = await getResults(guildId, channelId);
    const results = filterResultsByDateRange(
      allResults,
      effectiveStartDate?.startTimestamp,
      effectiveEndDate?.endTimestamp,
    );

    if (results.length === 0) {
      return undefined;
    }

    const latestResult = getLatestResult(results);
    const unresolvedNicknames = onlyCache ? [] : await matchNicknames(results, guildId, channel);

    logger.info({ resultsCount: results.length }, 'Calculating scores for leaderboard');
    const userStats = await calculateAverageScores(
      results,
      guildId,
      failScore,
      minPlays,
      playerBlocklist,
    );

    const hasTemporaryOverrides =
      allTime ||
      rawStartDate !== undefined ||
      rawEndDate !== undefined ||
      optionFailScore !== undefined ||
      optionSortMode !== undefined ||
      optionMinPlays !== undefined;

    if (!hasTemporaryOverrides) {
      await setLatestStatSummary({
        guildId,
        channelId,
        userStats,
        timestamp: latestResult.timestamp,
        messageId: latestResult.messageId,
      });
    }

    return {
      resultsCount: results.length,
      unresolvedNicknames,
      userStats,
    };
  });

  const dateRangeLabel = formatDateRangeLabel(effectiveStartDate, effectiveEndDate);

  if (!statsData) {
    const rangeSuffix = dateRangeLabel ? ` (${dateRangeLabel})` : '';
    await interaction.editReply({
      content: `No Wordle results found in ${channelMention(channelId)}${rangeSuffix}.`,
    });
    return;
  }

  const { resultsCount, unresolvedNicknames, userStats } = statsData;

  const sortedUserStats = sortUserStats(userStats, sortMode);
  const displayedUserStats =
    maxPlayers === undefined ? sortedUserStats : sortedUserStats.slice(0, maxPlayers);

  const statsLines = displayedUserStats.map((stats, index) => {
    const rank = index + 1;
    const idDisplay = stats.isNickname
      ? stats.userIdOrNickname
      : userMention(stats.userIdOrNickname);
    const primaryScore =
      sortMode === 'average'
        ? `${stats.average.toFixed(3)} avg`
        : `${stats.upperBound.toFixed(3)} U`;
    const secondaryScore =
      sortMode === 'average'
        ? `${stats.upperBound.toFixed(2)} U`
        : `${stats.average.toFixed(2)} avg`;
    return `${renderRank(rank)} ${primaryScore} - ${idDisplay} (${secondaryScore}, ${stats.count} game${stats.count === 1 ? '' : 's'}, ${stats.failCount} fail${stats.failCount === 1 ? '' : 's'})`;
  });

  const sortDescription =
    sortMode === 'average' ? 'average score' : '95% confidence upper bound (U)';

  let titlePrefix = 'Stats';
  if (allTime && maxPlayers !== undefined) {
    titlePrefix = `All-time top ${maxPlayers} stats`;
  } else if (allTime) {
    titlePrefix = 'All-time stats';
  } else if (maxPlayers !== undefined) {
    titlePrefix = `Top ${maxPlayers} stats`;
  }

  const metaParts: string[] = [];
  if (dateRangeLabel) metaParts.push(dateRangeLabel);
  metaParts.push(`fails score as ${failScore}`);

  const contentLines = [
    `-# ${titlePrefix} for ${resultsCount} game${resultsCount === 1 ? '' : 's'} in ${channelMention(channelId)} (${metaParts.join(', ')}). Sorted by ${sortDescription}.`,
    ...(statsLines.length > 0 ? statsLines : ['No players match the current filters.']),
  ];

  if (unresolvedNicknames.length > 0) {
    contentLines.push(
      `These nicknames need to be manually matched: ${unresolvedNicknames.map((n) => `\`${n}\``).join(', ')}.`,
    );
  }

  if (!canSendMessage(channel)) {
    contentLines.push(
      `-# btw, this bot can reply to the daily results when the ranks change if it has the Send Messages and Read Message History permissions in ${channelMention(channelId)}.`,
    );
  }

  const [firstChunk, ...followUpChunks] = splitLinesIntoMessages(contentLines);

  await interaction.editReply({
    content: firstChunk ?? 'No stats available.',
  });

  const replyChannel = interaction.channel;
  /* eslint-disable no-await-in-loop */
  for (const chunk of followUpChunks) {
    if (!isDev && replyChannel instanceof TextChannel && canSendMessage(replyChannel)) {
      await replyChannel.send({ content: chunk });
    } else {
      await interaction.followUp({
        content: chunk,
        flags: isDev ? MessageFlags.Ephemeral : undefined,
      });
    }
  }
  /* eslint-enable no-await-in-loop */
}

export async function handleStats(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  await runStats(interaction, logger);
}

export async function handleStatsTop10(
  interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
  logger: Logger,
): Promise<void> {
  await runStats(interaction, logger, 10);
}

export async function handleResultsMessageCreated(
  msg: Message<true>,
  logger: Logger,
): Promise<void> {
  const { guildId, channelId, channel } = msg;
  logger.info('Parsing results message created');
  if (!(channel instanceof TextChannel)) {
    logger.warn({ channelType: channel.type }, 'Invalid channel type, must be text channel');
    return;
  }

  const replyContent = await withChannelLock(guildId, channelId, async () => {
    const prevStatSummary = await getLatestStatSummary(guildId, channelId);
    await saveHistoricalResults({
      ignoreCache: false,
      logger,
      guildId,
      channel,
    });

    const channelSettings = await getChannelSettings(guildId, channelId);
    const startTimestamp = channelSettings?.startDate
      ? parseUtcDate(channelSettings.startDate, 'start-date').startTimestamp
      : undefined;

    const allResults = await getResults(guildId, channelId);
    const results = filterResultsByDateRange(allResults, startTimestamp);

    if (results.length === 0) {
      logger.info('No results within configured start-date, skipping ranking change');
      return undefined;
    }

    const latestResult = getLatestResult(results);

    await matchNicknames(results, guildId, channel);

    const failScore = channelSettings?.failScore ?? DEFAULT_FAIL_SCORE;
    const sortMode: SortMode = channelSettings?.sortMode ?? 'confidence';
    const minPlays = channelSettings?.minPlays ?? DEFAULT_MIN_PLAYS;
    const playerBlocklist = channelSettings?.playerBlocklist ?? [];

    logger.info({ resultsCount: results.length }, 'Calculating scores for ranking change');
    const newUserStats = await calculateAverageScores(
      results,
      guildId,
      failScore,
      minPlays,
      playerBlocklist,
    );

    await setLatestStatSummary({
      guildId,
      channelId,
      userStats: newUserStats,
      timestamp: latestResult.timestamp,
      messageId: latestResult.messageId,
    });

    if (!prevStatSummary) {
      logger.warn('No previous user stats to compare against');
      return undefined;
    }
    const prevUserStats = prevStatSummary.userStats;

    if (prevStatSummary.messageId === latestResult.messageId) {
      logger.warn('Comparing the same results message, skipping');
      return undefined;
    }

    const prevSortedUserStats = sortUserStats(prevUserStats, sortMode);
    const newSortedUserStats = sortUserStats(newUserStats, sortMode);

    const prevUserRank = new Map<string, number>();
    for (const [index, userStat] of prevSortedUserStats.entries()) {
      prevUserRank.set(userStat.userIdOrNickname, index + 1);
    }

    interface RankChange {
      userIdOrNickname: string;
      isNickname: boolean;
      newRank: number;
      oldRank?: number;
      diff?: number;
    }
    const rankChanges: RankChange[] = [];
    for (const [index, userStat] of newSortedUserStats.entries()) {
      const oldRank = prevUserRank.get(userStat.userIdOrNickname);
      const newRank = index + 1;
      if (oldRank !== newRank) {
        const diff = oldRank === undefined ? oldRank : newRank - oldRank;
        rankChanges.push({
          userIdOrNickname: userStat.userIdOrNickname,
          newRank,
          oldRank,
          diff,
          isNickname: userStat.isNickname,
        });
      }
    }

    if (rankChanges.length === 0) {
      logger.debug('No rank changes detected, skipping message');
      return undefined;
    }

    const sortedRankChanges = rankChanges.toSorted(
      (a, b) => (a.diff ?? 0) - (b.diff ?? 0) || a.newRank - b.newRank,
    );

    const statsLines = sortedRankChanges.map((rankChange) => {
      let diffChange: string;
      if (!rankChange.diff) {
        diffChange = '🆕';
      } else if (rankChange.diff < 0) {
        // if diff is negative, the user moved up the rankings (5 -> 4)
        diffChange = `🔼 +${(rankChange.diff * -1).toFixed(0)}`;
      } else {
        // if diff is positive, the user moved down the rankings (1 -> 2)
        diffChange = `🔻 -${rankChange.diff.toFixed(0)}`;
      }
      const idDisplay = rankChange.isNickname
        ? rankChange.userIdOrNickname
        : userMention(rankChange.userIdOrNickname);
      const rankBeforeAfter =
        rankChange.oldRank === undefined
          ? `? ➡️ #${rankChange.newRank}`
          : `#${rankChange.oldRank} to #${rankChange.newRank}`;
      return `${diffChange} ${idDisplay} (${rankBeforeAfter})`;
    });

    const contentLines = [`## Ranking order changed!`, ...statsLines];

    // truncate to fit within Discord message limit
    while (contentLines.join('\n').length > 2000) {
      contentLines.pop();
    }

    return contentLines.join('\n');
  });

  if (!replyContent) {
    return;
  }

  logger.debug('Replying to message');
  await msg.reply(replyContent);
}
