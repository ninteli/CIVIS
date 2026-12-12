const { Events, ActivityType, InteractionContextType } = require('discord.js');
const debug = require('../agent/debug');
const brain = require('../agent/brain');
const rateLimit = require('../agent/rate-limit');
const antiNuke = require('../agent/anti-nuke');
const { isGuildOwner } = require('../agent/permissions');
const versionManager = require('../version');
const auditSuggestions = require('./audit-suggestions');
const userApp = require('./user-app');
const {
  buildNoticePayload,
  buildChatReplyPayload,
  sanitizePublicError,
} = require('./format');

function applyVersionPresence(client, version = versionManager.getCurrentVersion()) {
  if (!client || !client.user || typeof client.user.setPresence !== 'function') {
    return null;
  }
  const statusText = versionManager.formatStatusText(version);
  client.user.setPresence({
    status: 'online',
    activities: [
      {
        name: statusText,
        state: statusText,
        type: ActivityType.Custom,
      },
    ],
  });
  return statusText;
}

function cleanMessage(content, clientUser) {
  let cleaned = content;
  if (clientUser) {
    cleaned = cleaned.replace(new RegExp('<@!?' + clientUser.id + '>', 'g'), '');
  }
  cleaned = cleaned.replace(/^[\s,;:!?.]+/, '');
  cleaned = cleaned.replace(/\s+/g, ' ');
  return cleaned.trim();
}

function registerEvents(client) {
  client.once('clientReady', () => {
    const version = versionManager.getCurrentVersion();
    const statusText = applyVersionPresence(client, version);
    console.log(
      '[events] Connecte en tant que ' +
        client.user.tag +
        ' (' +
        (statusText || 'v' + version) +
        ')'
    );
  });

  client.on(Events.GuildAuditLogEntryCreate, (auditLogEntry, guild) => {
    Promise.resolve(auditSuggestions.handleAuditLogEntry(auditLogEntry, guild, client)).catch(
      (err) => {
        console.error('[events] Erreur audit log suggestion :', err);
      }
    );
  });

  client.on('messageCreate', async (message) => {
    if (message.author.bot) return;
    const isDirectMessage = !message.guild;
    if (!isDirectMessage && !message.mentions.has(client.user)) return;

    if (!isDirectMessage && !isGuildOwner(message.guild, message.member || message.author)) {
      const lock = antiNuke.checkUserLockout(message.guild.id, message.author.id);
      if (lock.locked) {
        const mins = Math.floor(lock.remainingSec / 60);
        const secs = lock.remainingSec % 60;
        const timeLabel = mins > 0 ? `${mins} min ${secs}s` : `${secs}s`;
        return message.reply(
          buildNoticePayload({
            type: 'error',
            title: '🚨 Acces bloque par l anti-nuke',
            description:
              `Toute intervention envers CIVIS est bloquee pour toi pendant encore **${timeLabel}**.\n` +
              `• **Motif** : ${lock.reason}`,
          })
        );
      }
    }

    const userText = cleanMessage(message.content || '', client.user);

    let attachmentContext = null;
    if (isDirectMessage && message.attachments) {
      const attRes = await userApp.fetchFirstTextAttachment(message.attachments);
      if (!attRes.ok && attRes.found && !userText) {
        return message.reply(
          buildNoticePayload({
            type: 'warning',
            title: '⚠️ Pièce jointe illisible',
            description: attRes.error,
          })
        );
      }
      if (attRes.ok && attRes.found && attRes.attachment) {
        attachmentContext = attRes.attachment;
      }
    }

    if (!userText && !attachmentContext) {
      if (isDirectMessage) {
        return message.reply(
          buildNoticePayload({
            type: 'primary',
            title: '🦊 CIVIS — Message privé',
            description:
              'Bonjour ! Tu peux discuter librement avec moi ici sans `@mention`.\n' +
              '• Pose directement ta question ou joins un fichier `.md` / `.json` / `.txt`\n' +
              '• `/brouillon` : préparer un plan JSON importable avec `/import`\n' +
              '• `/set apikey` : configurer ta clé API personnelle (optionnel)',
          })
        );
      }
      return message.reply(
        buildNoticePayload({
          type: 'primary',
          title: '🦊 CIVIS',
          description:
            'Oui ? Tu voulais me dire quelque chose ?\n> Utilise `/ask`, `/agent` ou `/plan`, ou pose directement ta question en me mentionnant.',
        })
      );
    }

    const limit = rateLimit.acquire(message.author.id);
    if (!limit.ok) {
      return message.reply(
        buildNoticePayload({
          type: 'warning',
          title: '⏳ Un instant...',
          description: limit.message,
        })
      );
    }

    try {
      if (typeof message.channel?.sendTyping === 'function') {
        await Promise.resolve(message.channel.sendTyping()).catch(() => {});
      }

      const memoryKey = isDirectMessage
        ? userApp.resolveChatMemoryKey({
            guild: null,
            channelId: message.channel?.id,
            userId: message.author.id,
            context: InteractionContextType.BotDM,
            isPrivate: false,
          })
        : message.channel.id;

      const result = await brain.processMessage({
        userText: userText || 'Analyse ce fichier joint et resume son contenu.',
        attachmentContext,
        channelId: memoryKey,
        authorName:
          message.member?.displayName ||
          message.author.globalName ||
          message.author.username,
        authorId: message.author.id,
        guild: message.guild || null,
        member: message.member || null,
        client,
        isPrivate: isDirectMessage,
      });

      if (!isDirectMessage && result.containsPrivateData) {
        const privatePayload = buildChatReplyPayload({
          content:
            '🔒 *Réponse envoyée en message privé car des données restreintes du serveur **' +
            (message.guild?.name || 'Discord') +
            '** ont été consultées.*\n\n' +
            String(result.content || ''),
          usedTool: result.usedTool,
          toolArgs: result.toolArgs,
          stats: result.stats,
          question: userText || attachmentContext?.name || '',
          isDebug: false,
          mode: 'chat',
        });

        let dmSent = false;
        if (typeof message.author?.send === 'function') {
          try {
            await message.author.send(privatePayload);
            dmSent = true;
          } catch {
            dmSent = false;
          }
        }

        await message.reply(
          buildNoticePayload({
            type: dmSent ? 'info' : 'warning',
            title: '🔒 Réponse privée protégée',
            description: dmSent
              ? 'Des données restreintes du serveur ont été consultées : je t’ai envoyé la réponse en **message privé**. Astuce : utilise `/ask prive:true` pour une réponse éphémère ici.'
              : 'Cette réponse contient des données restreintes du serveur et ne peut pas être publiée dans ce salon public (impossible de t’envoyer un MP). Utilise `/ask` avec `prive:true` pour la consulter en éphémère.',
          })
        );
      } else {
        await message.reply(
          buildChatReplyPayload({
            content: result.content,
            usedTool: result.usedTool,
            toolArgs: result.toolArgs,
            stats: result.stats,
            question: userText || attachmentContext?.name || '',
            isDebug: !isDirectMessage && debug.isEnabled(message.channel.id),
            mode: 'chat',
          })
        );
      }
    } catch (err) {
      console.error('[events] Erreur :', err);
      await message.reply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur',
          description: sanitizePublicError(
            err,
            'Une erreur interne est survenue (service IA temporairement indisponible).'
          ),
        })
      );
    } finally {
      rateLimit.release(message.author.id);
    }
  });
}

registerEvents.applyVersionPresence = applyVersionPresence;

module.exports = registerEvents;
