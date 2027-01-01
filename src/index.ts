// Require the necessary discord.js classes
import { Client, Events, GatewayIntentBits, MessageFlags } from 'discord.js';

import {
  deployCommands,
  nicknameCommand,
  settingsCommand,
  statsCommand,
  statsTop10Command,
} from './commands.ts';
import { botToken } from './config.ts';
import { closeDb, waitForChannelLocks } from './data.ts';
import {
  handleAddNickname,
  handleListNicknames,
  handleRemoveNickname,
} from './handlers/nickname.ts';
import {
  handleBlocklist,
  handleClearCache,
  handleSetSettings,
  handleShowSettings,
  handleUnsetSettings,
} from './handlers/settings.ts';
import { handleResultsMessageCreated, handleStats, handleStatsTop10 } from './handlers/stats.ts';
import { canSendMessage, generateInviteUrl, isScoreSummaryMessage } from './handlers/utils.ts';
import { baseLogger } from './logger.ts';

import type { ChatInputCommandInteraction } from 'discord.js';
import type { Logger } from 'pino';

// Create a new client instance
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildPresences,
    GatewayIntentBits.GuildMessages,
  ],
  allowedMentions: { parse: [] },
});

client.once(Events.ClientReady, async (readyClient) => {
  baseLogger.info({ nickname: readyClient.user.tag }, 'Client ready');
  const inviteUrl = generateInviteUrl(readyClient);
  baseLogger.info({ inviteUrl }, 'Invite URL');
  try {
    await deployCommands(readyClient.user.id);
  } catch (error) {
    baseLogger.error({ error }, 'Error deploying commands');
  }
});

async function handlerWrap(
  handler: (
    interaction: ChatInputCommandInteraction<'cached' | 'raw'>,
    logger: Logger,
  ) => Promise<void>,
  interaction: ChatInputCommandInteraction,
) {
  const logger = baseLogger.child({ guildId: interaction.guildId, interactionId: interaction.id });
  try {
    if (!interaction.inGuild()) {
      throw new Error('This command can only be used in a guild');
    }
    await handler(interaction, logger);
  } catch (error) {
    logger.error({ error }, 'Error handling interaction');
    const content =
      error instanceof Error ? error.message : 'There was an error while executing this command!';
    try {
      if (interaction.replied) {
        await interaction.followUp({
          content,
          flags: MessageFlags.Ephemeral,
        });
      } else if (interaction.deferred) {
        try {
          await interaction.editReply({
            content,
          });
        } catch {
          await interaction.followUp({
            content,
            flags: MessageFlags.Ephemeral,
          });
        }
      } else {
        await interaction.reply({
          content,
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (replyError) {
      logger.error({ error: replyError }, 'Failed to send error reply');
    }
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === statsCommand.name) {
      await handlerWrap(handleStats, interaction);
    } else if (interaction.commandName === statsTop10Command.name) {
      await handlerWrap(handleStatsTop10, interaction);
    } else if (interaction.commandName === nicknameCommand.name) {
      const sub = interaction.options.getSubcommand();
      if (sub === 'add') await handlerWrap(handleAddNickname, interaction);
      else if (sub === 'remove') await handlerWrap(handleRemoveNickname, interaction);
      else if (sub === 'list') await handlerWrap(handleListNicknames, interaction);
    } else if (interaction.commandName === settingsCommand.name) {
      const group = interaction.options.getSubcommandGroup();
      const sub = interaction.options.getSubcommand();
      if (group === 'unset') await handlerWrap(handleUnsetSettings, interaction);
      else if (group === 'blocklist') await handlerWrap(handleBlocklist, interaction);
      else if (sub === 'show') await handlerWrap(handleShowSettings, interaction);
      else if (sub === 'set') await handlerWrap(handleSetSettings, interaction);
      else if (sub === 'clear-cache') await handlerWrap(handleClearCache, interaction);
    }
  }
});

client.on(Events.MessageCreate, async (msg) => {
  if (!canSendMessage(msg.channel)) {
    return;
  }
  const logger = baseLogger.child({
    guildId: msg.guildId,
    msgId: msg.id,
    handler: 'MessageCreate',
  });
  if (!msg.inGuild()) {
    logger.trace('Ignoring non-guild message');
    return;
  }
  if (!isScoreSummaryMessage(msg)) {
    logger.trace('Ignoring non-score summary message');
    return;
  }
  try {
    await handleResultsMessageCreated(msg, logger);
  } catch (error) {
    logger.error({ error }, 'Error handling results message');
  }
});

client.on(Events.Debug, (msg) => baseLogger.trace(msg));
client.on(Events.Warn, (msg) => baseLogger.warn(msg));
client.on(Events.Error, (error) => baseLogger.error(error));

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  baseLogger.info({ signal }, 'Shutting down');
  try {
    await client.destroy();
    await waitForChannelLocks(5000);
    await closeDb();
  } catch (error) {
    baseLogger.error({ error }, 'Error during shutdown');
  } finally {
    // eslint-disable-next-line n/no-process-exit, unicorn/no-process-exit
    process.exit(0);
  }
}

process.on('SIGTERM', () => {
  shutdown('SIGTERM').catch(() => {});
});
process.on('SIGINT', () => {
  shutdown('SIGINT').catch(() => {});
});

// Log in to Discord with your client's token
client.login(botToken);
