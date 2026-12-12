const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  MessageFlags,
} = require('discord.js');
const actionLogs = require('./action-logs');
const userApp = require('./user-app');
const rateLimit = require('../agent/rate-limit');
const { isGuildOwner, hasPermission } = require('../agent/permissions');
const { canMemberViewChannel } = require('../agent/tool-executor');
const {
  COLORS,
  buildV2Card,
  buildV2Message,
  formatDiscordTimestamp,
} = require('./ui-v2');
const { SAFE_ALLOWED_MENTIONS, buildNoticePayload } = require('./format');

const CUSTOM_ID_PREFIX = 'logs:';
const ALLOWED_PANEL_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
]);
const defaultRateLimiter = rateLimit.createRateLimiter({ cooldownMs: 5_000 });

function clampText(text, maxLen) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length <= maxLen ? s : s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function checkGuildManagePermission(interaction) {
  if (!interaction.guild) {
    return {
      ok: false,
      payload: userApp.buildServerRequiredPayload({ commandName: 'logs', interaction }),
    };
  }
  if (
    !isGuildOwner(interaction.guild, interaction.member) &&
    !hasPermission(interaction.member, 'ManageGuild')
  ) {
    return {
      ok: false,
      payload: buildNoticePayload({
        type: 'error',
        title: '🔒 Permission requise',
        description: 'Permission requise : Gérer le serveur (`ManageGuild`).',
        ephemeral: true,
      }),
    };
  }
  return { ok: true };
}

function buildChannelSelectRow(status, guild) {
  const menu = new ChannelSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:channel')
    .setPlaceholder('📢 Choisir un salon de logs...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  if (status.mode === 'channel' && status.channelId && guild?.channels?.cache?.has(status.channelId)) {
    menu.setDefaultChannels(status.channelId);
  }

  return new ActionRowBuilder().addComponents(menu);
}

function buildActionButtonsRow(status, confirmReset) {
  if (confirmReset) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:reset_confirm')
        .setLabel('✅ Confirmer la réinitialisation')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:reset_cancel')
        .setLabel('↩️ Annuler')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  const isOff = !status.enabled || status.mode === 'off';
  const isWebhook = status.mode === 'webhook';
  const hasExplicitConfig = status.mode !== 'auto' || Boolean(status.updatedAt);

  const buttons = [
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:webhook')
      .setLabel('🔐 Webhook')
      .setStyle(isWebhook ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:test')
      .setLabel('🧪 Tester')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(isOff),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:toggle')
      .setLabel(isOff ? '🟢 Activer (Auto)' : '🛑 Désactiver')
      .setStyle(isOff ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:refresh')
      .setLabel('📊 Actualiser')
      .setStyle(ButtonStyle.Secondary),
  ];

  if (hasExplicitConfig) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:reset')
        .setLabel('🗑️ Réinitialiser')
        .setStyle(ButtonStyle.Danger)
    );
  }

  return new ActionRowBuilder().addComponents(...buttons);
}

function buildLogsPanelPayload(
  guild,
  client,
  { feedback = null, confirmReset = false, ephemeral = true } = {}
) {
  const status = actionLogs.getGuildLogStatus(guild.id);
  const isOff = !status.enabled || status.mode === 'off';
  const decryptFailed = Boolean(status.mode === 'webhook' && status.decryptError);

  let color = COLORS.INFO;
  let subtitleMode = 'Détection automatique (#logs)';
  const configLines = [];

  if (isOff) {
    color = COLORS.NEUTRAL;
    subtitleMode = 'Désactivés';
    configLines.push('• **Mode actif** : 🔴 **Désactivé**');
    configLines.push(
      '> Choisis un salon ci-dessous, configure un webhook ou clique sur **🟢 Activer (Auto)** pour réactiver.'
    );
  } else if (status.mode === 'webhook') {
    if (decryptFailed) {
      color = COLORS.DANGER;
      subtitleMode = 'Webhook illisible';
      configLines.push('• **Mode actif** : ⚠️ **Webhook illisible** (reconfiguration requise)');
      configLines.push(
        '> Impossible de déchiffrer l’URL enregistrée : clique sur **🔐 Webhook** pour la reconfigurer.'
      );
    } else {
      color = COLORS.SUCCESS;
      subtitleMode = 'Webhook personnalisé chiffré';
      configLines.push('• **Mode actif** : 🔐 **Webhook personnalisé chiffré**');
      configLines.push(
        `• **Webhook** : \`${status.maskedWebhookUrl || 'inconnu'}\` *(AES-256-GCM)*`
      );
    }
  } else if (status.mode === 'channel') {
    const targetChan = guild?.channels?.cache?.get(status.channelId) || null;
    const perms = targetChan?.permissionsFor?.(client?.user);
    const canSend = perms ? perms.has(PermissionFlagsBits.SendMessages) : true;
    const canWebhook = perms ? perms.has(PermissionFlagsBits.ManageWebhooks) : true;

    color = !targetChan || !canSend ? COLORS.WARNING : COLORS.SUCCESS;
    subtitleMode = 'Salon dédié configuré';
    configLines.push('• **Mode actif** : 🟢 **Salon configuré**');
    configLines.push(`• **Salon cible** : <#${status.channelId}>`);
    if (!targetChan) {
      configLines.push('• **État** : ⚠️ Salon introuvable dans le cache du serveur');
    } else if (!canSend) {
      configLines.push('• **Permissions** : ⚠️ Permission `SendMessages` manquante pour le bot');
    } else if (!canWebhook) {
      configLines.push(
        '• **Permissions** : ℹ️ `ManageWebhooks` absente (repli automatique sur cartes V2)'
      );
    } else {
      configLines.push('• **Permissions** : 🟢 Webhook prêt (`ManageWebhooks` accordée)');
    }
  } else {
    const autoChan = actionLogs.findAutoLogChannel(guild, client);
    color = autoChan ? COLORS.SUCCESS : COLORS.WARNING;
    subtitleMode = autoChan ? `Auto (#${autoChan.name})` : 'Auto (aucun #logs trouvé)';
    configLines.push('• **Mode actif** : 🟢 **Détection automatique (`#logs`)**');
    if (autoChan) {
      const perms = autoChan.permissionsFor?.(client?.user);
      const whOk = perms ? perms.has(PermissionFlagsBits.ManageWebhooks) : true;
      configLines.push(
        `• **Salon détecté** : <#${autoChan.id}> (\`${autoChan.name}\`) — ${
          whOk ? 'Webhook prêt' : 'Sans `ManageWebhooks` (repli message)'
        }`
      );
    } else {
      configLines.push(
        '• **Salon détecté** : ⚠️ Aucun salon `#logs` trouvé. Sélectionne un salon ci-dessous ou crée `#logs`.'
      );
    }
  }

  if (status.updatedAt || status.updatedBy) {
    const updatedMs = status.updatedAt ? Date.parse(status.updatedAt) : NaN;
    const updatedText = Number.isFinite(updatedMs)
      ? formatDiscordTimestamp(updatedMs, 'R')
      : 'inconnu';
    const byText = status.updatedBy ? ` par <@${status.updatedBy}>` : '';
    configLines.push(`• **Mise à jour** : ${updatedText}${byText}`);
  }

  if (feedback?.type === 'error') {
    color = COLORS.DANGER;
  } else if (confirmReset || feedback?.type === 'warning') {
    color = COLORS.WARNING;
  }

  const sections = [
    {
      heading: '⚙️ Configuration actuelle',
      body: configLines.join('\n'),
    },
    {
      heading: '📡 Événements journalisés',
      body:
        '• Actions de modération / gestion, exécutions `/plan`, alertes Anti-Nuke & sauvegardes AutoMod\n' +
        '• Métadonnées IA incluses (fournisseur, modèle, tokens / fallback local)',
    },
  ];

  if (confirmReset) {
    sections.push({
      heading: '⚠️ Confirmer la réinitialisation',
      body:
        'Veux-tu réinitialiser la configuration des logs pour **' +
        clampText(guild.name, 80) +
        '** ? Le webhook/salon personnalisé sera effacé et CIVIS reviendra en détection automatique (`#logs`).',
    });
  } else if (feedback && (feedback.title || feedback.body)) {
    sections.push({
      heading: feedback.title || 'ℹ️ Diagnostic',
      body: feedback.body || '—',
    });
  }

  const actionRows = [];
  if (confirmReset) {
    actionRows.push(buildActionButtonsRow(status, true));
  } else {
    actionRows.push(buildChannelSelectRow(status, guild));
    actionRows.push(buildActionButtonsRow(status, false));
  }

  const card = buildV2Card({
    color,
    title: '🧾 CIVIS — Configuration des logs',
    subtitle: `${clampText(guild.name, 60)} • ${subtitleMode}`,
    sections,
    footer: '🔐 Webhooks chiffrés AES-256-GCM • Repli auto en carte V2 si ManageWebhooks absent',
    actionRows,
  });

  return buildV2Message(card, {
    ephemeral,
    allowedMentions: SAFE_ALLOWED_MENTIONS,
  });
}

function buildWebhookModal() {
  const urlInput = new TextInputBuilder()
    .setCustomId('logs_webhook_url')
    .setLabel('URL de webhook Discord (HTTPS)')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(300)
    .setPlaceholder('https://discord.com/api/webhooks/123456789/abcdef...');

  return new ModalBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'modal:webhook')
    .setTitle('Configurer un webhook de logs')
    .addComponents(new ActionRowBuilder().addComponents(urlInput));
}

async function deferComponentUpdate(interaction) {
  if (typeof interaction.deferUpdate === 'function') {
    await interaction.deferUpdate();
    return { ephemeral: false };
  }
  if (typeof interaction.deferReply === 'function') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  return { ephemeral: true };
}

async function deferModalResponse(interaction) {
  if (
    typeof interaction.isFromMessage === 'function' &&
    interaction.isFromMessage() &&
    typeof interaction.deferUpdate === 'function'
  ) {
    await interaction.deferUpdate();
    return { ephemeral: false };
  }
  if (typeof interaction.deferReply === 'function') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
  return { ephemeral: true };
}

async function handleLogsCommand(interaction) {
  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }
  return interaction.reply(
    buildLogsPanelPayload(interaction.guild, interaction.client, { ephemeral: true })
  );
}

async function handleLogsSelect(interaction) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'select:channel') {
    const channelId = Array.isArray(interaction.values) ? interaction.values[0] : null;
    if (!channelId) return;

    const targetChannel =
      interaction.guild.channels?.cache?.get(channelId) ||
      (typeof interaction.guild.channels?.fetch === 'function'
        ? await interaction.guild.channels.fetch(channelId).catch(() => null)
        : null);

    if (!targetChannel) {
      return interaction.update(
        buildLogsPanelPayload(interaction.guild, interaction.client, {
          feedback: {
            type: 'error',
            title: '❌ Salon introuvable',
            body: 'Impossible de trouver ce salon sur le serveur.',
          },
          ephemeral: false,
        })
      );
    }

    if (targetChannel.guildId && targetChannel.guildId !== interaction.guild.id) {
      return interaction.update(
        buildLogsPanelPayload(interaction.guild, interaction.client, {
          feedback: {
            type: 'error',
            title: '❌ Salon invalide',
            body: 'Ce salon n’appartient pas à ce serveur.',
          },
          ephemeral: false,
        })
      );
    }

    if (!ALLOWED_PANEL_CHANNEL_TYPES.has(targetChannel.type)) {
      return interaction.update(
        buildLogsPanelPayload(interaction.guild, interaction.client, {
          feedback: {
            type: 'error',
            title: '❌ Type de salon invalide',
            body: 'Sélectionne un salon textuel ou d’annonces.',
          },
          ephemeral: false,
        })
      );
    }

    if (!canMemberViewChannel(targetChannel, interaction.member, interaction.guild)) {
      return interaction.update(
        buildLogsPanelPayload(interaction.guild, interaction.client, {
          feedback: {
            type: 'error',
            title: '🔒 Accès refusé',
            body: 'Tu n’as pas accès à ce salon.',
          },
          ephemeral: false,
        })
      );
    }

    actionLogs.setLogChannel(interaction.guild.id, targetChannel.id, interaction.user?.id);
    actionLogs.clearWebhookCache(targetChannel.id);

    const perms = targetChannel.permissionsFor?.(interaction.client?.user);
    const warnings = [];
    if (perms && !perms.has(PermissionFlagsBits.SendMessages)) {
      warnings.push('⚠️ Le bot n’a pas la permission `SendMessages` dans ce salon.');
    }
    if (perms && !perms.has(PermissionFlagsBits.ManageWebhooks)) {
      warnings.push(
        'ℹ️ Permission `ManageWebhooks` absente : repli automatique sur les cartes V2 classiques.'
      );
    }

    const body =
      `• **Salon configuré** : <#${targetChannel.id}>` +
      (warnings.length > 0 ? '\n' + warnings.join('\n') : '');

    return interaction.update(
      buildLogsPanelPayload(interaction.guild, interaction.client, {
        feedback: {
          type: warnings.length > 0 ? 'warning' : 'success',
          title: '✅ Salon de logs configuré',
          body,
        },
        ephemeral: false,
      })
    );
  }
}

async function handleLogsButton(interaction, { logsRateLimit = defaultRateLimiter } = {}) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  const guild = interaction.guild;
  const client = interaction.client;
  const userId = interaction.user?.id;

  if (customId === CUSTOM_ID_PREFIX + 'btn:webhook') {
    return interaction.showModal(buildWebhookModal());
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:refresh') {
    return interaction.update(buildLogsPanelPayload(guild, client, { ephemeral: false }));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset') {
    return interaction.update(
      buildLogsPanelPayload(guild, client, { confirmReset: true, ephemeral: false })
    );
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset_cancel') {
    return interaction.update(buildLogsPanelPayload(guild, client, { ephemeral: false }));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset_confirm') {
    const prev = actionLogs.getGuildLogStatus(guild.id);
    if (prev.channelId) {
      actionLogs.clearWebhookCache(prev.channelId);
    }
    actionLogs.resetLogs(guild.id);
    return interaction.update(
      buildLogsPanelPayload(guild, client, {
        feedback: {
          type: 'info',
          title: '🗑️ Configuration réinitialisée',
          body: 'La configuration personnalisée a été effacée. Reprise en détection automatique (`#logs`).',
        },
        ephemeral: false,
      })
    );
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:toggle') {
    const status = actionLogs.getGuildLogStatus(guild.id);
    const isOff = !status.enabled || status.mode === 'off';
    if (isOff) {
      actionLogs.resetLogs(guild.id);
      return interaction.update(
        buildLogsPanelPayload(guild, client, {
          feedback: {
            type: 'success',
            title: '🟢 Logs réactivés (détection auto)',
            body: 'Les logs automatiques sont de nouveau actifs en détection `#logs`. Tu peux aussi choisir un salon dédié ci-dessus.',
          },
          ephemeral: false,
        })
      );
    }
    actionLogs.disableLogs(guild.id, userId);
    return interaction.update(
      buildLogsPanelPayload(guild, client, {
        feedback: {
          type: 'info',
          title: '🛑 Logs désactivés',
          body: 'Les logs automatiques sont désactivés pour ce serveur.',
        },
        ephemeral: false,
      })
    );
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:test') {
    const rateKey = `logs:${guild.id}:${userId || 'anon'}`;
    const limit = logsRateLimit.acquire(rateKey);
    if (!limit.ok) {
      return interaction.reply(
        buildNoticePayload({
          type: 'warning',
          title: '⏳ Un instant...',
          description: limit.message,
          ephemeral: true,
        })
      );
    }

    try {
      const { ephemeral } = await deferComponentUpdate(interaction);
      const res = await actionLogs.sendTestLog({
        guild,
        client,
        requesterId: userId,
        originChannelId: interaction.channel?.id || null,
      });

      const feedback = res.ok
        ? {
            type: 'success',
            title: '🧪 Log de test envoyé',
            body:
              `• **Livraison** : \`${res.delivery}\`` +
              (res.channelId ? `\n• **Salon** : <#${res.channelId}>` : ''),
          }
        : {
            type: 'warning',
            title: '⚠️ Échec du log de test',
            body:
              'Impossible d’envoyer le log de test (`' +
              (res.reason || res.error || 'inconnu') +
              '`).\n> Vérifie qu’un salon `#logs`, un salon configuré ou un webhook valide est accessible.',
          };

      return await interaction.editReply(
        buildLogsPanelPayload(guild, client, { feedback, ephemeral })
      );
    } finally {
      logsRateLimit.release(rateKey);
    }
  }
}

async function handleLogsModal(interaction) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX + 'modal:')) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'modal:webhook') {
    const { ephemeral } = await deferModalResponse(interaction);
    const url = interaction.fields.getTextInputValue('logs_webhook_url');
    const res = actionLogs.setWebhookUrl(interaction.guild.id, url, interaction.user?.id);

    const feedback = res.ok
      ? {
          type: 'success',
          title: '🔐 Webhook chiffré enregistré',
          body:
            '• **Webhook** : `' +
            res.maskedUrl +
            '` *(AES-256-GCM)*\n> Toutes les actions et infos IA y seront envoyées.',
        }
      : {
          type: 'error',
          title: '❌ Webhook invalide',
          body: res.error,
        };

    return interaction.editReply(
      buildLogsPanelPayload(interaction.guild, interaction.client, { feedback, ephemeral })
    );
  }
}

module.exports = {
  CUSTOM_ID_PREFIX,
  buildLogsPanelPayload,
  buildWebhookModal,
  handleLogsCommand,
  handleLogsSelect,
  handleLogsButton,
  handleLogsModal,
};
