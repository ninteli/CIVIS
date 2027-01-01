const {
  SlashCommandBuilder,
  ContextMenuCommandBuilder,
  ApplicationCommandType,
  PermissionFlagsBits,
  MessageFlags,
  ChannelType,
  AttachmentBuilder,
} = require('discord.js');
const debug = require('../agent/debug');
const brain = require('../agent/brain');
const memory = require('../agent/memory');
const llm = require('../agent/llm');
const planner = require('../agent/planner');
const rateLimit = require('../agent/rate-limit');
const userKeys = require('../agent/user-keys');
const antiNuke = require('../agent/anti-nuke');
const { isGuildOwner } = require('../agent/permissions');
const versionManager = require('../version');
const approvals = require('./approvals');
const plans = require('./plans');
const actionLogs = require('./action-logs');
const auditSuggestions = require('./audit-suggestions');
const serverExport = require('./server-export');
const planImport = require('./plan-import');
const userApp = require('./user-app');
const apiKeyPanel = require('./apikey-panel');
const { imageCommand, handleImage, saveImageKey } = require('./images');
const logsPanel = require('./logs-panel');
const suggestionsPanel = require('./suggestions-panel');
const { COLORS, buildV2Card, buildV2Message } = require('./ui-v2');
const {
  SAFE_ALLOWED_MENTIONS,
  formatActionPill,
  buildFallbackNotice,
  buildNoticePayload,
  buildChatReplyPayload,
  sanitizePublicError,
} = require('./format');

const exportRateLimit = rateLimit.createRateLimiter({ cooldownMs: 10_000 });
const apiKeyRateLimit = rateLimit.createRateLimiter({ cooldownMs: 5_000 });
const logsRateLimit = rateLimit.createRateLimiter({ cooldownMs: 5_000 });

function withUserAppSupport(builder) {
  return builder
    .setIntegrationTypes(...userApp.ALL_INTEGRATION_TYPES)
    .setContexts(...userApp.ALL_CONTEXTS);
}

const commandsData = [
  withUserAppSupport(imageCommand).toJSON(),
  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('ping')
      .setDescription('Teste si le bot est vivant')
  ).toJSON(),

  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('ask')
      .setDescription('Pose une question a CIVIS')
      .addStringOption((opt) =>
        opt.setName('question').setDescription('Ta question').setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('serveur')
          .setDescription('Importer des parametres du serveur a analyser (filtrés selon tes droits)')
          .setRequired(false)
          .addChoices(
            { name: 'Salons et categories', value: 'salons' },
            { name: 'Roles et permissions', value: 'roles' },
            { name: 'Salons + Roles', value: 'salons_roles' },
            { name: 'Parametres complets (selon tes droits)', value: 'complet' }
          )
      )
      .addChannelOption((opt) =>
        opt
          .setName('salon')
          .setDescription('Importer un salon ou une categorie specifique a analyser')
          .setRequired(false)
      )
      .addRoleOption((opt) =>
        opt
          .setName('role')
          .setDescription('Importer un role specifique (permissions et surcharges) a analyser')
          .setRequired(false)
      )
      .addAttachmentOption((opt) =>
        opt
          .setName('fichier')
          .setDescription('Fichier texte (.md, .json, .txt) a analyser (max 256 Ko)')
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName('prive')
          .setDescription('Reponse visible uniquement par toi (defaut : public)')
          .setRequired(false)
      )
  ).toJSON(),

  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('brouillon')
      .setDescription('Prepare hors-ligne un plan JSON CIVIS importable via /import')
      .addStringOption((opt) =>
        opt
          .setName('demande')
          .setDescription('Configuration serveur a preparer (salons, roles, permissions, AutoMod...)')
          .setRequired(true)
      )
      .addAttachmentOption((opt) =>
        opt
          .setName('export')
          .setDescription('Fichier .md issu de /export pour reutiliser les IDs du serveur (max 256 Ko)')
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName('prive')
          .setDescription('Reponse visible uniquement par toi (defaut : public)')
          .setRequired(false)
      )
  ).toJSON(),

  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('plan')
      .setDescription('Planifie et execute une configuration multi-etapes du serveur')
      .addStringOption((opt) =>
        opt
          .setName('demande')
          .setDescription('Configuration souhaitee (salons, categories, roles, permissions)')
          .setRequired(true)
      )
  ).toJSON(),

  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('debugmod')
      .setDescription('Active/desactive le mode debug pour ce salon (admin uniquement)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  ).toJSON(),

  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('set')
      .setDescription('Ouvre les panneaux de configuration CIVIS (clé API, logs, suggestions)')
      .addSubcommand((sub) =>
        sub
          .setName('apikey')
          .setDescription('Ouvre le panneau de configuration IA / clé API personnelle')
      )
      .addSubcommand((sub) =>
        sub
          .setName('logs')
          .setDescription('Ouvre le panneau de configuration des logs automatiques (Administrateurs)')
      )
      .addSubcommand((sub) =>
        sub
          .setName('suggestions')
          .setDescription(
            'Ouvre le panneau de configuration des suggestions proactives (Audit Logs)'
          )
      )
  ).toJSON(),
  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('export')
      .setDescription('Exporte en fichier .md toutes les informations accessibles du serveur')
      .addBooleanOption((opt) =>
        opt
          .setName('public')
          .setDescription('Publier le fichier dans ce salon (par defaut : visible uniquement par toi)')
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName('guide_ia')
          .setDescription('Inclure le guide de format JSON CIVIS pour IA externe (defaut : oui)')
          .setRequired(false)
      )
  ).toJSON(),
  withUserAppSupport(
    new SlashCommandBuilder()
      .setName('import')
      .setDescription('Importe et pre-valide un script JSON de modifications du serveur (genere par IA)')
      .addAttachmentOption((opt) =>
        opt
          .setName('fichier')
          .setDescription('Fichier .json contenant le plan d actions CIVIS (max 256 Ko)')
          .setRequired(false)
      )
      .addStringOption((opt) =>
        opt
          .setName('json')
          .setDescription('Script JSON colle directement (si aucun fichier n est joint)')
          .setRequired(false)
      )
  ).toJSON(),
  withUserAppSupport(
    new ContextMenuCommandBuilder()
      .setName(userApp.CONTEXT_MENU_NAMES.ASK_MESSAGE)
      .setType(ApplicationCommandType.Message)
  ).toJSON(),
  withUserAppSupport(
    new ContextMenuCommandBuilder()
      .setName(userApp.CONTEXT_MENU_NAMES.SUMMARIZE)
      .setType(ApplicationCommandType.Message)
  ).toJSON(),
  withUserAppSupport(
    new ContextMenuCommandBuilder()
      .setName(userApp.CONTEXT_MENU_NAMES.TRANSLATE)
      .setType(ApplicationCommandType.Message)
  ).toJSON(),
];

async function registerCommands(client) {
  try {
    // 1. Commandes globales uniquement (evite les doublons global + serveur)
    await client.application.commands.set(commandsData);
    console.log('[commands] ' + commandsData.length + ' commande(s) globale(s) enregistree(s)');

    // 2. Nettoyage d'eventuelles commandes par serveur restantes pour eviter le double affichage
    for (const [, guild] of client.guilds.cache) {
      try {
        await guild.commands.set([]);
        console.log('[commands] Doublons serveur nettoyes sur : ' + guild.name);
      } catch (e) {
        console.error('[commands] Erreur nettoyage serveur ' + guild.name + ' : ' + e.message);
      }
    }
  } catch (err) {
    console.error('[commands] Erreur enregistrement :', err);
  }
}

async function handleInteraction(interaction) {
  if (interaction.guild && interaction.user && !isGuildOwner(interaction.guild, interaction.member || interaction.user)) {
    const lock = antiNuke.checkUserLockout(interaction.guild.id, interaction.user.id);
    if (lock.locked) {
      const mins = Math.floor(lock.remainingSec / 60);
      const secs = lock.remainingSec % 60;
      const timeLabel = mins > 0 ? `${mins} min ${secs}s` : `${secs}s`;
      const ownerNote = interaction.guild.ownerId
        ? `\n> Seul le proprietaire du serveur (<@${interaction.guild.ownerId}>) peut lever ce blocage avant expiration.`
        : '';
      return interaction.reply(
        buildNoticePayload({
          type: 'error',
          title: '🚨 Acces bloque par l anti-nuke',
          description:
            `Toute intervention envers CIVIS est bloquee pour toi pendant encore **${timeLabel}**.\n` +
            `• **Motif** : ${lock.reason}` +
            ownerNote,
          ephemeral: true,
        })
      );
    }
  }

  if (interaction.isButton()) {
    if (interaction.customId && interaction.customId.startsWith('apikey:')) {
      return apiKeyPanel.handleApiKeyButton(interaction, { apiKeyRateLimit });
    }
    if (interaction.customId && interaction.customId.startsWith('logs:')) {
      return logsPanel.handleLogsButton(interaction, { logsRateLimit });
    }
    if (interaction.customId && interaction.customId.startsWith('suggestions:')) {
      return suggestionsPanel.handleSuggestionsButton(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('uapp:')) {
      return userApp.handleUserAppButton(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('plan:')) {
      return plans.handlePlanButton(interaction);
    }
    return approvals.handleApprovalButton(interaction);
  }
  if (
    (typeof interaction.isStringSelectMenu === 'function' && interaction.isStringSelectMenu()) ||
    (typeof interaction.isChannelSelectMenu === 'function' && interaction.isChannelSelectMenu())
  ) {
    if (interaction.customId && interaction.customId.startsWith('apikey:')) {
      return apiKeyPanel.handleApiKeySelect(interaction, { apiKeyRateLimit });
    }
    if (interaction.customId && interaction.customId.startsWith('logs:')) {
      return logsPanel.handleLogsSelect(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('suggestions:')) {
      return suggestionsPanel.handleSuggestionsSelect(interaction);
    }
    return;
  }
  if (typeof interaction.isModalSubmit === 'function' && interaction.isModalSubmit()) {
    if (interaction.customId?.startsWith('image-key:')) return saveImageKey(interaction);
    if (interaction.customId && interaction.customId.startsWith('apikey:')) {
      return apiKeyPanel.handleApiKeyModal(interaction, { apiKeyRateLimit });
    }
    if (interaction.customId && interaction.customId.startsWith('logs:')) {
      return logsPanel.handleLogsModal(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('suggestions:')) {
      return suggestionsPanel.handleSuggestionsModal(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('uapp:')) {
      return userApp.handleUserAppModal(interaction);
    }
    if (interaction.customId && interaction.customId.startsWith('plan:')) {
      return plans.handlePlanModal(interaction);
    }
    return;
  }
  if (
    typeof interaction.isMessageContextMenuCommand === 'function' &&
    interaction.isMessageContextMenuCommand()
  ) {
    return userApp.handleMessageContextMenu(interaction);
  }
  if (!interaction.isChatInputCommand()) return;

  const { commandName, channel, user, member } = interaction;

  if (commandName === 'image') return handleImage(interaction);

  if (commandName === 'ping') {
    const wsPing = interaction.client?.ws?.ping;
    const version = versionManager.getCurrentVersion();
    const pingLine =
      Number.isFinite(wsPing) && wsPing >= 0 ? `\n• **Latence passerelle** : \`${Math.round(wsPing)} ms\`` : '';
    return interaction.reply(
      buildNoticePayload({
        type: 'info',
        title: '🏓 Pong !',
        description:
          '🟢 **CIVIS est en ligne et operationnel.**' +
          `\n• **Version** : \`v${version}\`` +
          pingLine,
        footer: `🦊 CIVIS • v${version}`,
        ephemeral: true,
      })
    );
  }

  if (commandName === 'export') {
    if (!interaction.guild) {
      return interaction.reply(
        userApp.buildServerRequiredPayload({ commandName: 'export', interaction })
      );
    }

    const limit = exportRateLimit.acquire(user.id);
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

    const requestedPublic = interaction.options.getBoolean('public') === true;
    const canPublishPublic =
      isGuildOwner(interaction.guild, member) ||
      Boolean(
        member?.permissions?.has?.(PermissionFlagsBits.Administrator) ||
          member?.permissions?.has?.(PermissionFlagsBits.ManageGuild)
      );
    const isPublic = requestedPublic && canPublishPublic;
    const includeAiGuide = interaction.options.getBoolean('guide_ia') !== false;
    await interaction.deferReply(isPublic ? {} : { flags: MessageFlags.Ephemeral });

    try {
      const exp = await serverExport.buildServerExport({
        guild: interaction.guild,
        member,
        client: interaction.client,
        actionLogs,
        auditSuggestions,
        includeAiGuide,
      });

      const attachment = new AttachmentBuilder(Buffer.from(exp.markdown, 'utf8'), {
        name: exp.filename,
      });

      const sizeKb = (exp.bytes / 1024).toFixed(1);
      const scopeLabel = exp.access.isAdminOrOwner
        ? 'Complet (Administrateur)'
        : 'Filtre selon tes permissions';

      const summaryLines = [
        `• **Serveur** : ${interaction.guild.name} (\`${interaction.guild.id}\`)`,
        `• **Perimetre** : ${scopeLabel}`,
        `• **Contenu** : ${exp.stats.rolesCount} role(s), ${exp.stats.categoriesCount} categorie(s), ${exp.stats.channelsCount} salon(s), ${exp.stats.threadsCount} thread(s)`,
        `• **Ressources** : ${exp.stats.emojisCount} emoji(s), ${exp.stats.stickersCount} sticker(s), ${exp.stats.eventsCount} evenement(s)`,
        `• **Fichier** : \`${exp.filename}\` (${sizeKb} Ko)`,
      ];

      const noticeParts = [];
      if (!exp.access.isAdminOrOwner) {
        noticeParts.push(
          'Les salons prives et sections d administration auxquels tu n as pas acces ont ete automatiquement filtres.'
        );
      }
      if (requestedPublic && !canPublishPublic) {
        noticeParts.push(
          '🔒 Tu n as pas les permissions requises (ManageGuild) pour publier cet export dans le salon : il a ete envoye en mode prive (ephemere).'
        );
      }
      const notice = noticeParts.length > 0 ? noticeParts.join('\n') : null;

      const card = buildV2Card({
        color: COLORS.SUCCESS,
        title: '📄 Export Markdown du serveur',
        sections: [summaryLines.join('\n')],
        fileAttachments: [exp.filename],
        notice,
        footer: '🦊 CIVIS • Export serveur',
      });

      await interaction.editReply(
        buildV2Message(card, {
          ephemeral: !isPublic,
          files: [attachment],
        })
      );
    } catch (err) {
      console.error('[export] Erreur :', err);
      await interaction.editReply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur lors de l export',
          description: sanitizePublicError(
            err,
            'Impossible de generer l export Markdown du serveur.'
          ),
          ephemeral: !isPublic,
        })
      );
    } finally {
      exportRateLimit.release(user.id);
    }
    return;
  }

  if (commandName === 'import') {
    if (!interaction.guild) {
      return interaction.reply(
        userApp.buildServerRequiredPayload({ commandName: 'import', interaction })
      );
    }

    const attachment =
      typeof interaction.options.getAttachment === 'function'
        ? interaction.options.getAttachment('fichier')
        : null;
    const rawJsonText =
      typeof interaction.options.getString === 'function'
        ? interaction.options.getString('json')
        : null;

    if (!attachment && (!rawJsonText || !rawJsonText.trim())) {
      return interaction.reply(
        buildNoticePayload({
          type: 'info',
          title: '📥 Importer un script JSON CIVIS',
          description:
            'Fournis un fichier `.json` via l option `fichier` ou colle ton JSON via l option `json`.\n' +
            '> Astuce : utilise `/export` pour obtenir l etat complet du serveur ainsi que le guide de format JSON a transmettre a une IA externe (Gemini, etc.).',
          ephemeral: true,
        })
      );
    }

    const limit = rateLimit.acquire(user.id);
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

    await interaction.deferReply();

    try {
      const importRes = await planImport.loadAndValidateImportedPlan({
        attachment,
        rawJsonText,
        guild: interaction.guild,
        member,
      });

      if (!importRes.ok) {
        if (importRes.protectedChannel || importRes.securityAlert) {
          await actionLogs.logSecurityAlert({
            guild: interaction.guild,
            client: interaction.client,
            actorId: user.id,
            channelId: channel.id,
            title: '🛡️ Tentative sur salon protege bloquee (/import)',
            reason: importRes.error,
          });
        }
        await interaction.editReply(
          buildNoticePayload({
            type: 'warning',
            title: '⚠️ Script JSON invalide',
            description: importRes.error,
            footer: '💡 Tu peux copier cette erreur a ton IA externe pour corriger le script JSON.',
          })
        );
        return;
      }

      if (importRes.security?.antiNukeBlocked) {
        antiNuke.triggerLockout(interaction.guild.id, user.id, importRes.security.antiNukeReason);
        await actionLogs.logSecurityAlert({
          guild: interaction.guild,
          client: interaction.client,
          actorId: user.id,
          channelId: channel.id,
          title: '🚨 Anti-Nuke : script /import bloque en pre-validation',
          reason: importRes.security.antiNukeReason,
          details: `Plan "${importRes.plan.summary}" (${importRes.plan.steps.length} etape(s)) — approbation proprietaire requise.`,
          lockedMinutes: 10,
        });
      }

      memory.addActionMessage(channel.id, user.id, {
        role: 'user',
        content: `[import JSON] ${importRes.sourceLabel}`,
        authorName: member?.displayName || user.username,
      });
      if (importRes.plan?.summary) {
        memory.addActionMessage(channel.id, user.id, {
          role: 'assistant',
          content: `[import JSON] ${importRes.plan.summary}`,
        });
      }

      await plans.createPlanRequest({
        interaction,
        channel,
        guild: interaction.guild,
        requester: user,
        plan: importRes.plan,
        security: importRes.security,
        userText: `[import JSON] ${importRes.plan.summary}`,
        stats: importRes.stats,
        isDebug: debug.isEnabled(channel.id),
      });
    } catch (err) {
      console.error('[import] Erreur :', err);
      await interaction.editReply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur lors de l import JSON',
          description: sanitizePublicError(err, 'Impossible de charger ce script JSON.'),
        })
      );
    } finally {
      rateLimit.release(user.id);
    }
    return;
  }

  if (commandName === 'debugmod') {
    if (!interaction.guild) {
      return interaction.reply(
        userApp.buildServerRequiredPayload({ commandName: 'debugmod', interaction })
      );
    }
    if (!member?.permissions?.has(PermissionFlagsBits.ManageGuild)) {
      return interaction.reply(
        buildNoticePayload({
          type: 'error',
          title: '🔒 Permission requise',
          description: 'Permission requise : Gerer le serveur (`ManageGuild`).',
          ephemeral: true,
        })
      );
    }
    const nowEnabled = debug.toggle(channel.id);
    return interaction.reply(
      buildNoticePayload({
        type: nowEnabled ? 'accent' : 'neutral',
        title: nowEnabled ? '🧪 Mode Debug active' : '🧪 Mode Debug desactive',
        description: nowEnabled
          ? 'Mode debug active pour ce salon.\n> Les reponses de CIVIS afficheront les metriques IA detaillees.'
          : 'Mode debug desactive pour ce salon.',
        ephemeral: true,
      })
    );
  }

  if (commandName === 'set') {
    const sub = interaction.options?.getSubcommand?.();
    if (sub === 'apikey') {
      return apiKeyPanel.handleApiKeyCommand(interaction);
    }
    if (sub === 'logs') {
      return logsPanel.handleLogsCommand(interaction);
    }
    if (sub === 'suggestions') {
      return suggestionsPanel.handleSuggestionsCommand(interaction);
    }
  }

  if (commandName === 'plan') {
    if (!interaction.guild) {
      return interaction.reply(
        userApp.buildServerRequiredPayload({ commandName: 'plan', interaction })
      );
    }

    const limit = rateLimit.acquire(user.id);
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

    const demande = interaction.options.getString('demande');
    await interaction.deferReply();

    try {
      const planRes = await planner.buildValidatedPlan({
        userText: demande,
        guild: interaction.guild,
        member,
        authorId: user.id,
        channelId: channel.id,
      });

      if (!planRes.ok) {
        if (planRes.protectedChannel || planRes.securityAlert) {
          await actionLogs.logSecurityAlert({
            guild: interaction.guild,
            client: interaction.client,
            actorId: user.id,
            channelId: channel.id,
            title: '🛡️ Tentative sur salon protege bloquee (/plan)',
            reason: planRes.error,
          });
        }
        await interaction.editReply(
          buildNoticePayload({
            type: 'warning',
            title: '⚠️ Planification impossible',
            description: planRes.error,
            notice: buildFallbackNotice(planRes.stats).trim() || null,
          })
        );
        return;
      }

      if (planRes.security?.antiNukeBlocked) {
        antiNuke.triggerLockout(interaction.guild.id, user.id, planRes.security.antiNukeReason);
        await actionLogs.logSecurityAlert({
          guild: interaction.guild,
          client: interaction.client,
          actorId: user.id,
          channelId: channel.id,
          title: '🚨 Anti-Nuke : /plan bloque en pre-validation',
          reason: planRes.security.antiNukeReason,
          details: `Plan "${planRes.plan.summary}" (${planRes.plan.steps.length} etape(s)) — approbation proprietaire requise.`,
          lockedMinutes: 10,
        });
      }

      memory.addActionMessage(channel.id, user.id, {
        role: 'user',
        content: `[plan] ${demande}`,
        authorName: member?.displayName || user.username,
      });
      if (planRes.plan?.summary) {
        memory.addActionMessage(channel.id, user.id, {
          role: 'assistant',
          content: `[plan] ${planRes.plan.summary}`,
        });
      }

      await plans.createPlanRequest({
        interaction,
        channel,
        guild: interaction.guild,
        requester: user,
        plan: planRes.plan,
        security: planRes.security,
        userText: demande,
        stats: planRes.stats,
        isDebug: debug.isEnabled(channel.id),
      });
    } catch (err) {
      console.error('[plan] Erreur :', err);
      await interaction.editReply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur de planification',
          description: sanitizePublicError(
            err,
            'Une erreur interne est survenue lors de la planification.'
          ),
        })
      );
    } finally {
      rateLimit.release(user.id);
    }
    return;
  }

  if (commandName === 'brouillon') {
    const limit = rateLimit.acquire(user.id);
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

    const demande = interaction.options.getString('demande');
    const exportAttachment =
      typeof interaction.options?.getAttachment === 'function'
        ? interaction.options.getAttachment('export')
        : null;
    const isPrivate =
      typeof interaction.options?.getBoolean === 'function' &&
      interaction.options.getBoolean('prive') === true;

    await interaction.deferReply(isPrivate ? { flags: MessageFlags.Ephemeral } : {});

    try {
      let exportMarkdown = null;
      if (exportAttachment) {
        const attRes = await userApp.fetchTextAttachment(exportAttachment);
        if (!attRes.ok) {
          await interaction.editReply(
            buildNoticePayload({
              type: 'warning',
              title: '⚠️ Fichier export invalide',
              description: attRes.error,
              ephemeral: isPrivate,
            })
          );
          return;
        }
        exportMarkdown = attRes.text;
      }

      const draft = await planner.buildOfflineDraftPlan({
        userText: demande,
        exportMarkdown,
        authorId: user.id,
      });

      if (!draft.ok) {
        await interaction.editReply(
          buildNoticePayload({
            type: 'warning',
            title: '⚠️ Brouillon impossible',
            description: draft.error,
            notice: buildFallbackNotice(draft.stats).trim() || null,
            ephemeral: isPrivate,
          })
        );
        return;
      }

      const maxDisplayedSteps = 15;
      const stepLines = draft.plan.steps
        .slice(0, maxDisplayedSteps)
        .map((step, idx) => `${idx + 1}. ${planner.describePlanStep(step, {})}`);
      if (draft.plan.steps.length > maxDisplayedSteps) {
        stepLines.push(
          `... et ${draft.plan.steps.length - maxDisplayedSteps} autre(s) étape(s) dans le fichier joint.`
        );
      }

      const sections = [
        {
          heading: `📋 Étapes prévues (${draft.plan.steps.length})`,
          body: stepLines.join('\n'),
        },
      ];
      if (Array.isArray(draft.warnings) && draft.warnings.length > 0) {
        sections.push({
          heading: '⚠️ Points de vigilance',
          body: draft.warnings.map((w) => `• ${w}`).join('\n'),
        });
      }
      sections.push({
        heading: '📥 Appliquer sur un serveur',
        body: `Sur un serveur où CIVIS est installé, lance \`/import\` avec le fichier \`${draft.filename}\`.`,
      });

      const attachment = new AttachmentBuilder(Buffer.from(draft.jsonString, 'utf8'), {
        name: draft.filename,
      });

      const cardOptions = {
        color: COLORS.SUCCESS,
        title: '📝 Brouillon de plan CIVIS (hors-ligne)',
        subtitle: `💡 ${draft.plan.summary}`,
        sections,
        fileAttachments: [draft.filename],
        notice: buildFallbackNotice(draft.stats).trim() || null,
        footer: `🦊 CIVIS • Brouillon JSON (${draft.plan.steps.length} étape(s))`,
      };

      const actionRows = [];
      if (isPrivate) {
        const share = userApp.registerShareableReply({
          requesterId: user.id,
          cardOptions,
          files: [attachment],
        });
        actionRows.push(share.row);
      }

      const card = buildV2Card({
        ...cardOptions,
        actionRows,
      });

      await interaction.editReply(
        buildV2Message(card, {
          ephemeral: isPrivate,
          files: [attachment],
          allowedMentions: SAFE_ALLOWED_MENTIONS,
        })
      );
    } catch (err) {
      console.error('[brouillon] Erreur :', err);
      await interaction.editReply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur lors de la génération du brouillon',
          description: sanitizePublicError(err, 'Impossible de generer ce brouillon JSON.'),
          ephemeral: isPrivate,
        })
      );
    } finally {
      rateLimit.release(user.id);
    }
    return;
  }

  if (commandName === 'ask') {
    const question = interaction.options.getString('question');
    const rawServerScope =
      typeof interaction.options?.getString === 'function'
        ? interaction.options.getString('serveur')
        : null;
    const validAskScopes = Object.values(serverExport.ASK_SERVER_SCOPES);
    const normalizedServerScope =
      typeof rawServerScope === 'string' ? rawServerScope.trim().toLowerCase() : '';
    const serverScope = validAskScopes.includes(normalizedServerScope)
      ? normalizedServerScope
      : null;
    const selectedChannel =
      typeof interaction.options?.getChannel === 'function'
        ? interaction.options.getChannel('salon')
        : null;
    const selectedRole =
      typeof interaction.options?.getRole === 'function'
        ? interaction.options.getRole('role')
        : null;
    const hasServerImport = Boolean(serverScope || selectedChannel || selectedRole);

    if (hasServerImport && !interaction.guild) {
      return interaction.reply(
        buildNoticePayload({
          type: 'warning',
          title: '🔒 Serveur requis',
          description:
            'Les options `serveur`, `salon` et `role` nécessitent que CIVIS soit installé sur ce serveur Discord.\n' +
            '💡 Hors serveur, tu peux utiliser `/ask fichier:...` en joignant un fichier `.md` issu de `/export`.',
          ephemeral: true,
        })
      );
    }

    if (selectedChannel && interaction.guild) {
      const resolvedChannel =
        interaction.guild.channels?.cache?.get?.(selectedChannel.id) || selectedChannel;
      const threadParent =
        resolvedChannel.type === ChannelType.PrivateThread ||
        resolvedChannel.type === ChannelType.PublicThread ||
        resolvedChannel.type === ChannelType.AnnouncementThread
          ? resolvedChannel.parent ||
            (resolvedChannel.parentId
              ? interaction.guild.channels?.cache?.get?.(resolvedChannel.parentId)
              : null)
          : null;
      if (
        !serverExport.canMemberViewChannel(resolvedChannel, member, interaction.guild) ||
        (threadParent && !serverExport.canMemberViewChannel(threadParent, member, interaction.guild))
      ) {
        return interaction.reply(
          buildNoticePayload({
            type: 'warning',
            title: '🔒 Accès refusé au salon',
            description:
              "Tu n'as pas la permission de voir ce salon : CIVIS ne peut pas importer ses paramètres.",
            ephemeral: true,
          })
        );
      }
    }

    const limit = rateLimit.acquire(user.id);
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

    const isPrivate =
      typeof interaction.options?.getBoolean === 'function' &&
      interaction.options.getBoolean('prive') === true;
    const attachment =
      typeof interaction.options?.getAttachment === 'function'
        ? interaction.options.getAttachment('fichier')
        : null;
    const channelId = interaction.channelId || channel?.id || null;

    await interaction.deferReply(isPrivate ? { flags: MessageFlags.Ephemeral } : {});

    try {
      let attachmentContext = null;
      if (attachment) {
        const attRes = await userApp.fetchTextAttachment(attachment);
        if (!attRes.ok) {
          await interaction.editReply(
            buildNoticePayload({
              type: 'warning',
              title: '⚠️ Pièce jointe invalide',
              description: attRes.error,
              ephemeral: isPrivate,
            })
          );
          return;
        }
        attachmentContext = attRes;
      }

      let serverContext = null;
      if (hasServerImport) {
        const ctxRes = await serverExport.buildAskServerContext({
          guild: interaction.guild,
          member,
          client: interaction.client,
          channel: selectedChannel,
          role: selectedRole,
          scope: serverScope,
          actionLogs,
          auditSuggestions,
        });
        if (!ctxRes.ok) {
          await interaction.editReply(
            buildNoticePayload({
              type: 'warning',
              title: '⚠️ Import serveur impossible',
              description: ctxRes.error,
              ephemeral: isPrivate,
            })
          );
          return;
        }
        serverContext = ctxRes;
      }

      const memoryKey = userApp.resolveChatMemoryKey({
        guild: interaction.guild,
        channelId,
        userId: user.id,
        context: interaction.context,
        isPrivate,
      });
      const isDebug = Boolean(interaction.guild && channelId && debug.isEnabled(channelId));

      const result = await brain.processMessage({
        userText: question,
        attachmentContext,
        serverContext,
        channelId: memoryKey,
        authorName: member?.displayName || user.globalName || user.username,
        authorId: user.id,
        guild: interaction.guild || null,
        member: member || null,
        client: interaction.client,
        mode: 'chat',
        isPrivate,
      });

      const autoPrivateSwitch = !isPrivate && Boolean(interaction.guild && result.containsPrivateData);

      if (autoPrivateSwitch) {
        const privateNoticeContent =
          '🔒 *Réponse basculée automatiquement en éphémère (données restreintes du serveur détectées).*\n\n' +
          String(result.content || '');
        const ephemeralPayload = buildChatReplyPayload({
          content: privateNoticeContent,
          usedTool: result.usedTool,
          toolArgs: result.toolArgs,
          stats: result.stats,
          question,
          isDebug,
          mode: 'chat',
          actionOk: result.actionOk !== false,
          ephemeral: true,
          actionRows: [],
          contextLabel: serverContext?.label || null,
        });

        const publicRedirectNotice = buildNoticePayload({
          type: 'info',
          title: '🔒 Réponse envoyée en privé',
          description:
            'Des données restreintes du serveur ont été consultées : la réponse a été basculée en message éphémère visible uniquement par toi.',
          ephemeral: false,
        });

        if (typeof interaction.followUp === 'function') {
          await interaction.followUp(ephemeralPayload);
          if (typeof interaction.deleteReply === 'function') {
            await interaction.deleteReply().catch(async () => {
              await interaction.editReply(publicRedirectNotice).catch(() => {});
            });
          } else {
            await interaction.editReply(publicRedirectNotice);
          }
        } else {
          await interaction.editReply(
            buildNoticePayload({
              type: 'warning',
              title: '🔒 Contenu privé protégé',
              description:
                'Cette réponse contient des données restreintes du serveur. Relance `/ask` avec `prive:true` pour la consulter en éphémère.',
              ephemeral: false,
            })
          );
        }
      } else {
        const actionRows = [];
        if (isPrivate && !result.containsPrivateData) {
          const shareTitle =
            result.usedTool === 'search_app_directory'
              ? '🔎 CIVIS — App Directory Discord'
              : '🦊 CIVIS';
          const shareColor =
            result.usedTool === 'search_app_directory' ? COLORS.INFO : COLORS.PRIMARY;
          const shareSubtitleParts = [];
          if (result.usedTool) {
            shareSubtitleParts.push(formatActionPill(result.usedTool, result.toolArgs));
          }
          if (serverContext?.label) {
            shareSubtitleParts.push(`⚙️ ${serverContext.label}`);
          }
          const share = userApp.registerShareableReply({
            requesterId: user.id,
            cardOptions: {
              color: shareColor,
              title: shareTitle,
              subtitle: shareSubtitleParts.length > 0 ? shareSubtitleParts.join(' • ') : null,
              sections: [String(result.content || '—')],
              notice: buildFallbackNotice(result.stats).trim() || null,
            },
          });
          actionRows.push(share.row);
        }

        await interaction.editReply(
          buildChatReplyPayload({
            content: result.content,
            usedTool: result.usedTool,
            toolArgs: result.toolArgs,
            stats: result.stats,
            question,
            isDebug,
            mode: 'chat',
            actionOk: result.actionOk !== false,
            ephemeral: isPrivate,
            actionRows,
            contextLabel: serverContext?.label || null,
          })
        );
      }
    } catch (err) {
      console.error('[ask] Erreur :', err);
      await interaction.editReply(
        buildNoticePayload({
          type: 'error',
          title: '❌ Erreur',
          description: sanitizePublicError(err),
          ephemeral: isPrivate,
        })
      );
    } finally {
      rateLimit.release(user.id);
    }
  }
}

module.exports = {
  commandsData,
  registerCommands,
  handleInteraction,
  exportRateLimit,
  apiKeyRateLimit,
  logsRateLimit,
};
