const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ChannelType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  MessageFlags,
} = require('discord.js');
const auditSuggestions = require('./audit-suggestions');
const userApp = require('./user-app');
const { isGuildOwner, hasPermission } = require('../agent/permissions');
const { canMemberViewChannel } = require('../agent/tool-executor');
const {
  COLORS,
  buildV2Card,
  buildV2Message,
  formatDiscordTimestamp,
} = require('./ui-v2');
const { SAFE_ALLOWED_MENTIONS, buildNoticePayload } = require('./format');

const CUSTOM_ID_PREFIX = 'suggestions:';
const CUSTOM_COOLDOWN_SENTINEL = '__custom__';
const ALLOWED_PANEL_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
]);

const COOLDOWN_CHOICES = [
  {
    value: 15,
    label: '15 secondes (Réactif)',
    description: 'Suggestions très fréquentes après modifications',
    emoji: '⚡',
  },
  {
    value: 30,
    label: '30 secondes (Rapide)',
    description: 'Délai court entre deux analyses proactives',
    emoji: '🚀',
  },
  {
    value: 45,
    label: '45 secondes (Recommandé)',
    description: 'Équilibre par défaut entre réactivité et calme',
    emoji: '⚙️',
  },
  {
    value: 60,
    label: '1 minute (Équilibré)',
    description: 'Regroupe bien les éditions successives',
    emoji: '⏱️',
  },
  {
    value: 120,
    label: '2 minutes (Calme)',
    description: 'Limite les suggestions lors de grosses configurations',
    emoji: '🛡️',
  },
  {
    value: 300,
    label: '5 minutes (Espacé)',
    description: 'Une suggestion max toutes les 5 minutes',
    emoji: '🌙',
  },
  {
    value: 900,
    label: '15 minutes (Minimal)',
    description: 'Très discret, idéal pour les grands serveurs',
    emoji: '🧊',
  },
];

function clampText(text, maxLen) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length <= maxLen ? s : s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function checkGuildManagePermission(interaction) {
  if (!interaction.guild) {
    return {
      ok: false,
      payload: userApp.buildServerRequiredPayload({ commandName: 'suggestions', interaction }),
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

function buildChannelSelectRow(cfg, guild) {
  const menu = new ChannelSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:channel')
    .setPlaceholder('📢 Choisir le salon des suggestions...')
    .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);

  if (cfg.channelId && guild?.channels?.cache?.has(cfg.channelId)) {
    menu.setDefaultChannels(cfg.channelId);
  }

  return new ActionRowBuilder().addComponents(menu);
}

function buildCooldownSelectRow(currentCooldownSec) {
  const current = Number(currentCooldownSec) || auditSuggestions.DEFAULT_COOLDOWN_SEC;
  const menu = new StringSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:cooldown')
    .setPlaceholder(`⏱️ Cooldown entre suggestions (${current}s)...`);

  const hasPreset = COOLDOWN_CHOICES.some((c) => c.value === current);
  if (!hasPreset) {
    menu.addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel(`${current} secondes (actif)`)
        .setValue(String(current))
        .setDescription('Cooldown personnalisé actuellement configuré')
        .setEmoji('⏱️')
        .setDefault(true)
    );
  }

  for (const choice of COOLDOWN_CHOICES) {
    menu.addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel(choice.label)
        .setValue(String(choice.value))
        .setDescription(clampText(choice.description, 100))
        .setEmoji(choice.emoji)
        .setDefault(choice.value === current)
    );
  }

  menu.addOptions(
    new StringSelectMenuOptionBuilder()
      .setLabel('✏️ Saisir un cooldown personnalisé…')
      .setValue(CUSTOM_COOLDOWN_SENTINEL)
      .setDescription(
        `Entrer une durée entre ${auditSuggestions.MIN_COOLDOWN_SEC} et ${auditSuggestions.MAX_COOLDOWN_SEC} secondes`
      )
  );

  return new ActionRowBuilder().addComponents(menu);
}

function buildActionButtonsRow(cfg, confirmReset) {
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

  const hasConfig = Boolean(cfg.enabled || cfg.channelId || cfg.updatedAt);

  const buttons = [
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:toggle')
      .setLabel(cfg.enabled ? '🛑 Désactiver' : '🟢 Activer')
      .setStyle(cfg.enabled ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:cooldown')
      .setLabel('⏱️ Cooldown')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:refresh')
      .setLabel('📊 Actualiser')
      .setStyle(ButtonStyle.Secondary),
  ];

  if (hasConfig) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:reset')
        .setLabel('🗑️ Réinitialiser')
        .setStyle(ButtonStyle.Danger)
    );
  }

  return new ActionRowBuilder().addComponents(...buttons);
}

async function buildSuggestionsPanelPayload(
  guild,
  client,
  { feedback = null, confirmReset = false, ephemeral = true } = {}
) {
  const cfg = auditSuggestions.getGuildConfig(guild.id);
  const resolvedChan = cfg.channelId
    ? await auditSuggestions.resolveSuggestionChannel(guild, client, cfg)
    : null;
  const botMe = guild.members?.me;
  const hasViewAudit = botMe?.permissions?.has(PermissionFlagsBits.ViewAuditLog);

  let color = cfg.enabled ? COLORS.SUCCESS : COLORS.NEUTRAL;
  if (cfg.enabled && (!resolvedChan || hasViewAudit === false)) {
    color = COLORS.WARNING;
  }
  if (feedback?.type === 'error') {
    color = COLORS.DANGER;
  } else if (confirmReset || feedback?.type === 'warning') {
    color = COLORS.WARNING;
  }

  const lines = [
    cfg.enabled ? '• **Statut** : 🟢 **Actives**' : '• **Statut** : 🔴 **Désactivées**',
  ];

  if (cfg.channelId) {
    lines.push(
      `• **Salon cible** : <#${cfg.channelId}>` +
        (!resolvedChan ? ' *(⚠️ introuvable ou inaccessible en écriture)*' : '')
    );
  } else {
    lines.push(
      '• **Salon cible** : ⚠️ Aucun salon configuré *(sélectionne un salon ci-dessous)*'
    );
  }

  lines.push(`• **Cooldown entre suggestions** : \`${cfg.cooldownSec}s\``);
  lines.push(
    '• **Permission `ViewAuditLog`** : ' +
      (hasViewAudit === true
        ? '🟢 Accordée'
        : hasViewAudit === false
          ? '🔴 Manquante *(active « Voir les logs du serveur » sur le rôle du bot)*'
          : 'Inconnue')
  );

  if (cfg.updatedAt || cfg.updatedBy) {
    const updatedMs = cfg.updatedAt ? Date.parse(cfg.updatedAt) : NaN;
    const updatedText = Number.isFinite(updatedMs)
      ? formatDiscordTimestamp(updatedMs, 'R')
      : 'inconnu';
    const byText = cfg.updatedBy ? ` par <@${cfg.updatedBy}>` : '';
    lines.push(`• **Mise à jour** : ${updatedText}${byText}`);
  }

  const sections = [
    {
      heading: '⚙️ Configuration actuelle',
      body: lines.join('\n'),
    },
    {
      heading: '🔍 Fonctionnement',
      body:
        '• CIVIS observe les modifications manuelles dans les Audit Logs (salons, rôles, AutoMod, événements, onboarding)\n' +
        '• Lorsqu’une suite utile est détectée, un plan validable par boutons est proposé dans le salon cible',
    },
  ];

  if (confirmReset) {
    sections.push({
      heading: '⚠️ Confirmer la réinitialisation',
      body:
        'Veux-tu réinitialiser la configuration des suggestions pour **' +
        clampText(guild.name, 80) +
        '** ? Les suggestions seront désactivées et le salon cible effacé.',
    });
  } else if (feedback && (feedback.title || feedback.body)) {
    sections.push({
      heading: feedback.title || 'ℹ️ Diagnostic',
      body: feedback.body || '—',
    });
  }

  const actionRows = [];
  if (confirmReset) {
    actionRows.push(buildActionButtonsRow(cfg, true));
  } else {
    actionRows.push(buildChannelSelectRow(cfg, guild));
    actionRows.push(buildCooldownSelectRow(cfg.cooldownSec));
    actionRows.push(buildActionButtonsRow(cfg, false));
  }

  const subtitle = cfg.enabled
    ? `${clampText(guild.name, 55)} • 🟢 Actives (${cfg.cooldownSec}s)`
    : `${clampText(guild.name, 55)} • 🔴 Désactivées`;

  const card = buildV2Card({
    color,
    title: '💡 CIVIS — Suggestions proactives (Audit Logs)',
    subtitle,
    sections,
    footer: '💡 Nécessite ManageGuild (admin) et ViewAuditLog (bot) • Plans validables par boutons',
    actionRows,
  });

  return buildV2Message(card, {
    ephemeral,
    allowedMentions: SAFE_ALLOWED_MENTIONS,
  });
}

function buildCooldownModal(currentCooldownSec = auditSuggestions.DEFAULT_COOLDOWN_SEC) {
  const input = new TextInputBuilder()
    .setCustomId('suggestions_cooldown_sec')
    .setLabel(
      `Délai en secondes (${auditSuggestions.MIN_COOLDOWN_SEC} à ${auditSuggestions.MAX_COOLDOWN_SEC})`
    )
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(2)
    .setMaxLength(4)
    .setPlaceholder(String(auditSuggestions.DEFAULT_COOLDOWN_SEC))
    .setValue(String(currentCooldownSec || auditSuggestions.DEFAULT_COOLDOWN_SEC));

  return new ModalBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'modal:cooldown')
    .setTitle('Cooldown des suggestions')
    .addComponents(new ActionRowBuilder().addComponents(input));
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

async function handleSuggestionsCommand(interaction) {
  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }
  const payload = await buildSuggestionsPanelPayload(interaction.guild, interaction.client, {
    ephemeral: true,
  });
  return interaction.reply(payload);
}

async function handleSuggestionsSelect(interaction) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  const selected = Array.isArray(interaction.values) ? interaction.values[0] : null;
  if (!selected) return;

  const guild = interaction.guild;
  const client = interaction.client;
  const userId = interaction.user?.id;

  if (customId === CUSTOM_ID_PREFIX + 'select:channel') {
    const targetChannel =
      guild.channels?.cache?.get(selected) ||
      (typeof guild.channels?.fetch === 'function'
        ? await guild.channels.fetch(selected).catch(() => null)
        : null);

    if (!targetChannel) {
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'error',
          title: '❌ Salon introuvable',
          body: 'Impossible de trouver ce salon sur le serveur.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    if (targetChannel.guildId && targetChannel.guildId !== guild.id) {
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'error',
          title: '❌ Salon invalide',
          body: 'Ce salon n’appartient pas à ce serveur.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    if (!ALLOWED_PANEL_CHANNEL_TYPES.has(targetChannel.type)) {
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'error',
          title: '❌ Type de salon invalide',
          body: 'Sélectionne un salon textuel ou d’annonces.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    if (!canMemberViewChannel(targetChannel, interaction.member, guild)) {
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'error',
          title: '🔒 Accès refusé',
          body: 'Tu n’as pas accès à ce salon.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    auditSuggestions.setSuggestionChannel(guild.id, targetChannel.id, userId);
    const perms = targetChannel.permissionsFor?.(client?.user);
    const warnSend =
      perms && !perms.has(PermissionFlagsBits.SendMessages)
        ? '\n⚠️ Le bot n’a pas la permission `SendMessages` dans ce salon.'
        : '';

    const payload = await buildSuggestionsPanelPayload(guild, client, {
      feedback: {
        type: warnSend ? 'warning' : 'success',
        title: '✅ Salon des suggestions configuré',
        body: `• **Salon cible** : <#${targetChannel.id}> *(suggestions activées)*${warnSend}`,
      },
      ephemeral: false,
    });
    return interaction.update(payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'select:cooldown') {
    if (selected === CUSTOM_COOLDOWN_SENTINEL) {
      const cfg = auditSuggestions.getGuildConfig(guild.id);
      return interaction.showModal(buildCooldownModal(cfg.cooldownSec));
    }

    const res = auditSuggestions.setCooldown(guild.id, Number(selected), userId);
    const feedback = res.ok
      ? {
          type: 'success',
          title: '⏱️ Cooldown mis à jour',
          body: `• **Délai minimal** : \`${res.config.cooldownSec}s\``,
        }
      : {
          type: 'error',
          title: '❌ Cooldown invalide',
          body: res.error,
        };

    const payload = await buildSuggestionsPanelPayload(guild, client, {
      feedback,
      ephemeral: false,
    });
    return interaction.update(payload);
  }
}

async function handleSuggestionsButton(interaction) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX)) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  const guild = interaction.guild;
  const client = interaction.client;
  const userId = interaction.user?.id;

  if (customId === CUSTOM_ID_PREFIX + 'btn:cooldown') {
    const cfg = auditSuggestions.getGuildConfig(guild.id);
    return interaction.showModal(buildCooldownModal(cfg.cooldownSec));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:refresh') {
    const payload = await buildSuggestionsPanelPayload(guild, client, { ephemeral: false });
    return interaction.update(payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset') {
    const payload = await buildSuggestionsPanelPayload(guild, client, {
      confirmReset: true,
      ephemeral: false,
    });
    return interaction.update(payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset_cancel') {
    const payload = await buildSuggestionsPanelPayload(guild, client, { ephemeral: false });
    return interaction.update(payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:reset_confirm') {
    auditSuggestions.resetGuildConfig(guild.id);
    const payload = await buildSuggestionsPanelPayload(guild, client, {
      feedback: {
        type: 'info',
        title: '🗑️ Configuration réinitialisée',
        body: 'Les suggestions proactives ont été désactivées et le salon cible effacé.',
      },
      ephemeral: false,
    });
    return interaction.update(payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:toggle') {
    const current = auditSuggestions.getGuildConfig(guild.id);
    if (current.enabled) {
      auditSuggestions.disableSuggestions(guild.id, userId);
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'info',
          title: '🛑 Suggestions proactives désactivées',
          body: 'Les suggestions automatiques sur Audit Logs sont désactivées pour ce serveur.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    const res = auditSuggestions.enableSuggestions(guild.id, userId);
    if (!res.ok) {
      const payload = await buildSuggestionsPanelPayload(guild, client, {
        feedback: {
          type: 'warning',
          title: '⚠️ Salon requis',
          body: 'Choisis d’abord un salon cible dans le menu déroulant ci-dessus pour activer les suggestions.',
        },
        ephemeral: false,
      });
      return interaction.update(payload);
    }

    const hasViewAudit = guild.members?.me?.permissions?.has(PermissionFlagsBits.ViewAuditLog);
    const warnAudit =
      hasViewAudit === false
        ? '\n⚠️ Permission `ViewAuditLog` manquante pour le bot.'
        : '';

    const payload = await buildSuggestionsPanelPayload(guild, client, {
      feedback: {
        type: warnAudit ? 'warning' : 'success',
        title: '💡 Suggestions proactives activées',
        body: `✅ Les suggestions sur Audit Logs sont maintenant actives dans <#${res.config.channelId}>.${warnAudit}`,
      },
      ephemeral: false,
    });
    return interaction.update(payload);
  }
}

async function handleSuggestionsModal(interaction) {
  const customId = String(interaction.customId || '');
  if (!customId.startsWith(CUSTOM_ID_PREFIX + 'modal:')) return;

  const perm = checkGuildManagePermission(interaction);
  if (!perm.ok) {
    return interaction.reply(perm.payload);
  }

  if (customId === CUSTOM_ID_PREFIX + 'modal:cooldown') {
    const { ephemeral } = await deferModalResponse(interaction);
    const raw = interaction.fields.getTextInputValue('suggestions_cooldown_sec');
    const parsed = Number(String(raw || '').trim());
    const res = auditSuggestions.setCooldown(
      interaction.guild.id,
      parsed,
      interaction.user?.id
    );

    const feedback = res.ok
      ? {
          type: 'success',
          title: '⏱️ Cooldown mis à jour',
          body: `• **Délai minimal** : \`${res.config.cooldownSec}s\``,
        }
      : {
          type: 'error',
          title: '❌ Cooldown invalide',
          body: res.error,
        };

    const payload = await buildSuggestionsPanelPayload(interaction.guild, interaction.client, {
      feedback,
      ephemeral,
    });
    return interaction.editReply(payload);
  }
}

module.exports = {
  CUSTOM_ID_PREFIX,
  CUSTOM_COOLDOWN_SENTINEL,
  COOLDOWN_CHOICES,
  buildSuggestionsPanelPayload,
  buildCooldownModal,
  handleSuggestionsCommand,
  handleSuggestionsSelect,
  handleSuggestionsButton,
  handleSuggestionsModal,
};
