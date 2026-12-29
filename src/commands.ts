import { ChannelType, REST, Routes, SlashCommandBuilder } from 'discord.js';

import { botToken } from './config.ts';

function buildStatsCommand(name: string, description: string) {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .addChannelOption((option) =>
      option
        .setName('wordle-channel')
        .setDescription('Your Wordle text channel. The default is this channel.')
        .setRequired(false)
        .addChannelTypes(ChannelType.GuildText),
    )
    .addStringOption((option) =>
      option
        .setName('start-date')
        .setDescription(
          'Include results posted on or after this UTC date (YYYY-MM-DD). Defaults to channel setting.',
        )
        .setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('end-date')
        .setDescription('Include results posted on or before this UTC date (YYYY-MM-DD).')
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('all-time')
        .setDescription('If true, ignores the channel start-date setting to show all-time stats.')
        .setRequired(false),
    )
    .addBooleanOption((option) =>
      option
        .setName('ignore-cache')
        .setDescription('If true, forces reprocessing of channel messages from Discord.')
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('fail-score')
        .setDescription(
          'The score a failed Wordle attempt (X/6) should count as. Defaults to your channel settings, then 7.',
        )
        .setMinValue(0)
        .setRequired(false),
    )
    .addStringOption((option) =>
      option
        .setName('sort-mode')
        .addChoices(
          { name: 'Average', value: 'average' },
          { name: 'Confidence', value: 'confidence' },
        )
        .setDescription(
          'Sort by average or 95% confidence upper bound. Defaults to your channel settings, then confidence.',
        )
        .setRequired(false),
    )
    .addIntegerOption((option) =>
      option
        .setName('min-plays')
        .setDescription(
          'Minimum number of plays to be on the leaderboard. Defaults to your channel settings, then 0.',
        )
        .setMinValue(0)
        .setRequired(false),
    );
}

export const statsCommand = buildStatsCommand('stats', 'Get Wordle stats');

export const statsTop10Command = buildStatsCommand('stats_top_10', 'Get top 10 Wordle stats');

export const nicknameCommand = new SlashCommandBuilder()
  .setName('nickname')
  .setDescription('Manage nickname mappings')
  .addSubcommand((sub) =>
    sub
      .setName('add')
      .setDescription('Link a past nickname to a user')
      .addUserOption((option) =>
        option.setName('user').setDescription('The user to link the nickname to').setRequired(true),
      )
      .addStringOption((option) =>
        option
          .setName('nickname')
          .setDescription('The nickname to link to the user')
          .setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('remove')
      .setDescription('Remove a linked nickname')
      .addStringOption((nickname) =>
        nickname.setName('nickname').setDescription('The nickname to remove').setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('list')
      .setDescription('List all nicknames')
      .addUserOption((option) =>
        option
          .setName('start-token')
          .setDescription(
            'Starts the list from this user. For lists longer than the message limit,',
          )
          .setRequired(false),
      ),
  );

export const settingsCommand = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Manage channel settings for the channel this command is run in')
  .addSubcommand((sub) =>
    sub
      .setName('set')
      .setDescription('Set channel setting default')
      .addIntegerOption((option) =>
        option
          .setName('fail-score')
          .setDescription('The score a failed Wordle attempt (X/6) should count as. Defaults to 7.')
          .setMinValue(0)
          .setRequired(false),
      )
      .addStringOption((option) =>
        option
          .setName('sort-mode')
          .setDescription('Sort by average or 95% confidence upper bound. Defaults to confidence.')
          .addChoices(
            { name: 'Average', value: 'average' },
            { name: 'Confidence', value: 'confidence' },
          )
          .setRequired(false),
      )
      .addIntegerOption((option) =>
        option
          .setName('min-plays')
          .setDescription('Minimum number of plays to be on the leaderboard. Defaults to 0.')
          .setMinValue(0)
          .setRequired(false),
      )
      .addStringOption((option) =>
        option
          .setName('start-date')
          .setDescription('Include results on/after this UTC date (YYYY-MM-DD) for season resets.')
          .setRequired(false),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('unset')
      .setDescription('Reset channel setting to application default')
      .addSubcommand((sub) =>
        sub
          .setName('fail-score')
          .setDescription(
            'The score a failed Wordle attempt (X/6) should count as. Defaults to 7.',
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('sort-mode')
          .setDescription('Sort by average or 95% confidence upper bound. Defaults to confidence.'),
      )
      .addSubcommand((sub) =>
        sub
          .setName('min-plays')
          .setDescription('Minimum number of plays to be on the leaderboard. Defaults to 0.'),
      )
      .addSubcommand((sub) =>
        sub
          .setName('start-date')
          .setDescription('Clear the season start-date cutoff and include all-time results.'),
      ),
  )
  .addSubcommandGroup((group) =>
    group
      .setName('blocklist')
      .setDescription('Manage the list of players that will be excluded from the leaderboard')
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('Add a player to the blocklist')
          .addUserOption((option) =>
            option
              .setName('user')
              .setDescription('The player to add to the blocklist')
              .setRequired(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('remove')
          .setDescription('Remove a player from the blocklist')
          .addUserOption((option) =>
            option
              .setName('user')
              .setDescription('The player to remove from the blocklist')
              .setRequired(true),
          ),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('show').setDescription('Display the current channel settings'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('clear-cache')
      .setDescription(
        'Clear cached Wordle results for this channel (keeps settings and nicknames).',
      ),
  );

const commands = [statsCommand, statsTop10Command, nicknameCommand, settingsCommand];

export async function deployCommands(clientId: string): Promise<void> {
  const rest = new REST().setToken(botToken);
  await rest.put(Routes.applicationCommands(clientId), { body: commands.map((c) => c.toJSON()) });
}
