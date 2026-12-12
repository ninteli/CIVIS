const {
  AutoModerationActionType,
  ChannelType,
  ChannelFlags,
  ChannelFlagsBitField,
  GuildOnboardingMode,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  PermissionsBitField,
} = require('discord.js');
const { resolveColor, findExplicitColorInText } = require('./colors');
const {
  normalizeKey,
  extractSnowflakeId,
  isManagedChannelType,
  supportsTextProperties,
  isVoiceLikeChannelType,
  resolveChannelTypeInput,
  getChannelTypeLabel,
  isSpoilerChannel,
  parseOptionalBoolean,
  parseCooldownArg,
} = require('./channel-types');
const {
  getPermissionLabel,
  normalizeRequiredPerms,
  isGuildOwner,
  checkBotPermissions,
  checkMemberAuthorization,
} = require('./permissions');
const {
  MAX_PROMPT_TITLE_LEN,
  MAX_OPTION_TITLE_LEN,
  MAX_OPTION_DESC_LEN,
  MAX_WELCOME_DESC_LEN,
  MAX_WELCOME_CHANNEL_DESC_LEN,
  MAX_WELCOME_CHANNELS,
  WELCOME_SUPPORTED_CHANNEL_TYPES,
  ONBOARDING_SUPPORTED_CHANNEL_TYPES,
  isCommunityGuild,
  resolvePromptType,
  getPromptTypeLabel,
  resolveOnboardingMode,
  getOnboardingModeLabel,
  resolveGuildEmojiInput,
  stripLeadingEmojiFromTitle,
  serializeOnboardingSnapshot,
  serializeWelcomeScreenSnapshot,
  findPromptInSnapshot,
  findOptionInPrompt,
  validateSelfAssignableRoles,
  diagnoseOnboardingCompliance,
  findOnboardingAndWelcomeReferences,
  formatOnboardingSummary,
  formatWelcomeScreenSummary,
} = require('./onboarding');
const {
  ARCHIVED_AUTOMOD_PREFIX,
  MAX_RULE_NAME_LEN,
  MAX_EXEMPT_ROLES,
  MAX_EXEMPT_CHANNELS,
  AUTOMOD_TRIGGER_QUOTAS,
  AUTOMOD_ALERT_CHANNEL_TYPES,
  AUTOMOD_EXEMPT_CHANNEL_TYPES,
  canMemberManageAutoMod,
  resolveTriggerType,
  getTriggerTypeLabel,
  getEventTypeForTrigger,
  getActionTypeLabel,
  applyIncrementalList,
  buildTriggerMetadata,
  buildActionsPayload,
  fetchAutoModRules,
  isArchivedAutoModRule,
  pickOldestArchivedRule,
  findAutoModRule,
  serializeAutoModRuleSnapshot,
  sanitizeAutoModExportFilename,
  buildArchivedAutoModRuleExportMarkdown,
  findAutoModReferences,
  formatAutoModRulesSummary,
} = require('./automod');
const {
  MAX_EVENT_NAME_LEN,
  MAX_EVENT_DESC_LEN,
  MAX_FUTURE_HORIZON_MS,
  getEventEntityTypeLabel,
  getEventStatusLabel,
  extractEventTitleArg,
  extractEventRefArg,
  extractEventStartArg,
  extractEventEndArg,
  extractEventEntityTypeArg,
  formatEventDateDisplay,
  parseEventDateTime,
  resolveEventLocationInput,
  fetchGuildEvents,
  canMemberViewEvent,
  findGuildEvent,
  getEventStartMs,
  getEventEndMs,
  serializeEventSnapshot,
  formatEventLocationDisplay,
  formatEventsSummary,
  findScheduledEventReferences,
} = require('./scheduled-events');
const antiNuke = require('./anti-nuke');
const actionLogs = require('../discord/action-logs');
const { readResponseTextWithLimit } = require('./llm');

const DELETE_CONFIRM_TIMEOUT_MS = 30_000;
const ARCHIVED_ROLE_PREFIX = '[Archivé] ';
const MAX_APP_DIRECTORY_BYTES = 512 * 1024;

const normalizeText = normalizeKey;

function findRoleByName(guild, roleName) {
  const clean = String(roleName || '').trim();
  if (!clean || !guild?.roles?.cache) return null;
  const roleId = extractSnowflakeId(clean);
  if (roleId) {
    return guild.roles.cache.get(roleId) || null;
  }
  const lower = clean.toLowerCase();
  const normalized = normalizeText(clean);
  return (
    guild.roles.cache.find((r) => r.name.toLowerCase() === lower) ||
    guild.roles.cache.find((r) => normalizeText(r.name) === normalized) ||
    null
  );
}

function findManagedChannelByName(guild, channelName) {
  const clean = String(channelName || '').trim().replace(/^#/, '');
  if (!clean || !guild?.channels?.cache) return null;
  const channelId = extractSnowflakeId(clean);
  if (channelId) {
    const byId = guild.channels.cache.get(channelId);
    return byId && isManagedChannelType(byId.type) ? byId : null;
  }
  const lower = clean.toLowerCase();
  const sanitized = sanitizeChannelName(clean);
  const normalized = normalizeText(clean);
  const candidates = Array.from(guild.channels.cache.values()).filter((c) =>
    isManagedChannelType(c.type)
  );
  return (
    candidates.find((c) => c.name.toLowerCase() === lower) ||
    (sanitized && candidates.find((c) => c.name.toLowerCase() === sanitized)) ||
    candidates.find((c) => normalizeText(c.name) === normalized) ||
    (sanitized && candidates.find((c) => sanitizeChannelName(c.name) === sanitized)) ||
    null
  );
}

function formatHexColor(num) {
  return '#' + num.toString(16).padStart(6, '0').toUpperCase();
}

function sanitizeChannelName(raw) {
  return String(raw || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 100);
}

function formatTextChannelName(raw) {
  return String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 100);
}

function parsePermissionFlags(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((p) => String(p).trim())
    .filter((key) => Object.prototype.hasOwnProperty.call(PermissionsBitField.Flags, key));
}

function authorizeAction({
  toolName,
  args,
  userText,
  mode,
  guild,
  member,
  requiredPermission,
  requiredPermissions,
  targetChannel,
  targetRole,
  targetRoles,
  requestedPermFlags,
  allowManagedRoles = false,
  title,
  summaryLines,
}) {
  const reqPerms = normalizeRequiredPerms(requiredPermission, requiredPermissions);
  const allRolesMap = new Map();
  if (targetRole) allRolesMap.set(targetRole.id || targetRole, targetRole);
  if (Array.isArray(targetRoles)) {
    for (const r of targetRoles) {
      if (r) allRolesMap.set(r.id || r, r);
    }
  }
  const combinedTargetRoles = [...allRolesMap.values()];

  const botCheck = checkBotPermissions({
    guild,
    requiredPermissions: reqPerms,
    targetChannel,
    targetRoles: combinedTargetRoles,
    requestedPermFlags,
    allowManagedRoles,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermissions: reqPerms,
    targetChannel,
    targetRoles: combinedTargetRoles,
    requestedPermFlags,
  });
  if (!memberCheck.authorized) {
    const roleIds = combinedTargetRoles.map((r) => r.id).filter(Boolean);
    return {
      ok: false,
      needsApproval: true,
      approval: {
        toolName,
        args,
        userText,
        mode,
        title,
        summaryLines,
        requiredPermission: reqPerms[0] || requiredPermission || null,
        requiredPermissions: reqPerms,
        requiredPermissionLabel: reqPerms.map(getPermissionLabel).join(', '),
        targetChannelId: targetChannel ? targetChannel.id : null,
        targetRoleId: targetRole ? targetRole.id : roleIds[0] || null,
        targetRoleIds: roleIds,
        requestedPermFlags: requestedPermFlags || [],
        reason: memberCheck.reason,
      },
    };
  }

  return { ok: true };
}

async function executeTool(
  toolName,
  args,
  {
    guild,
    member,
    client,
    mode,
    userText,
    confirmed = false,
    fetchFn,
    actionLogs: customActionLogs,
  }
) {
  mode = mode || 'chat';
  args = args && typeof args === 'object' ? args : {};
  const actionLogsImpl = customActionLogs || actionLogs;

  const { readTools, actionTools, getTool } = require('./tools');
  const toolDef = getTool(toolName);
  if (!guild && (!toolDef || toolDef.requiresGuild !== false)) {
    return { ok: false, error: 'Cette action doit etre effectuee dans un serveur Discord.' };
  }

  const allowed = mode === 'agent' ? actionTools : readTools;
  const allowedNames = allowed.map((t) => t.name);

  if (!allowedNames.includes(toolName)) {
    return {
      ok: false,
      error: 'Outil "' + toolName + '" non autorise en mode ' + mode + '.',
    };
  }

  try {
    switch (toolName) {
      case 'list_channels':
        return await listChannels(guild, member);
      case 'list_roles':
        return await listRoles(guild);
      case 'get_onboarding':
        return await getOnboardingTool(guild, member);
      case 'get_welcome_screen':
        return await getWelcomeScreenTool(guild, member);
      case 'list_automod_rules':
        return await listAutoModRulesTool(guild, member);
      case 'list_events':
        return await listEventsTool(guild, member);
      case 'create_channel':
        return await createChannel(args, guild, member, { mode, userText });
      case 'create_role':
        return await createRole(args, guild, member, { mode, userText });
      case 'modify_channel':
        return await modifyChannel(args, guild, member, { mode, userText });
      case 'modify_role_display':
        return await modifyRoleDisplay(args, guild, member, { mode, userText });
      case 'modify_role_perm':
        return await modifyRolePerm(args, guild, member, { mode, userText });
      case 'delete_channel':
        return await deleteChannel(args, guild, member, { mode, userText, confirmed });
      case 'delete_role':
        return await deleteRole(args, guild, member, { mode, userText, confirmed });
      case 'archive_channel':
        return await archiveChannelTool(args, guild, member, { mode, userText });
      case 'archive_role':
        return await archiveRoleTool(args, guild, member, { mode, userText });
      case 'create_category':
        return await createCategory(args, guild, member, { mode, userText });
      case 'set_channel_permissions':
        return await setChannelPermissions(args, guild, member, { mode, userText });
      case 'manage_onboarding_default_channels':
        return await manageOnboardingDefaultChannels(args, guild, member, { mode, userText });
      case 'upsert_onboarding_prompt':
        return await upsertOnboardingPrompt(args, guild, member, { mode, userText });
      case 'manage_onboarding_option':
        return await manageOnboardingOption(args, guild, member, { mode, userText });
      case 'delete_onboarding_prompt':
        return await deleteOnboardingPrompt(args, guild, member, { mode, userText, confirmed });
      case 'configure_onboarding':
        return await configureOnboarding(args, guild, member, { mode, userText });
      case 'configure_welcome_screen':
        return await configureWelcomeScreen(args, guild, member, { mode, userText });
      case 'create_automod_rule':
        return await createAutoModRuleTool(args, guild, member, {
          mode,
          userText,
          client,
          actionLogsImpl,
        });
      case 'modify_automod_rule':
        return await modifyAutoModRuleTool(args, guild, member, { mode, userText });
      case 'archive_automod_rule':
        return await archiveAutoModRuleTool(args, guild, member, { mode, userText });
      case 'delete_automod_rule':
        return await deleteAutoModRuleTool(args, guild, member, { mode, userText, confirmed });
      case 'create_event':
        return await createEventTool(args, guild, member, { mode, userText });
      case 'modify_event':
        return await modifyEventTool(args, guild, member, { mode, userText });
      case 'delete_event':
        return await deleteEventTool(args, guild, member, { mode, userText, confirmed });
      case 'search_app_directory':
        return await searchAppDirectory(args, { fetchFn });
      default:
        return { ok: false, error: 'Outil inconnu : ' + toolName };
    }
  } catch (err) {
    console.error('[tool-executor] Erreur ' + toolName + ' :', err);
    return { ok: false, error: err.message };
  }
}

function canMemberViewChannel(channel, member, guild) {
  if (!member) return true;
  if (isGuildOwner(guild, member) || member.permissions?.has?.(PermissionsBitField.Flags.Administrator)) {
    return true;
  }
  if (typeof channel?.permissionsFor === 'function') {
    const perms = channel.permissionsFor(member);
    if (!perms || typeof perms.has !== 'function') {
      return false;
    }
    return perms.has(PermissionsBitField.Flags.ViewChannel);
  }
  return true;
}

function isChannelPubliclyVisible(channel, guild) {
  if (!channel || !guild) return true;
  const everyoneRole = guild.roles?.everyone || guild.roles?.cache?.get?.(guild.id) || null;
  if (everyoneRole && typeof channel.permissionsFor === 'function') {
    const perms = channel.permissionsFor(everyoneRole);
    if (perms && typeof perms.has === 'function') {
      return perms.has(PermissionsBitField.Flags.ViewChannel);
    }
  }
  if (
    channel.permissionOverwrites?.cache?.get?.(guild.id)?.deny?.has?.(
      PermissionsBitField.Flags.ViewChannel
    )
  ) {
    return false;
  }
  return true;
}

async function listChannels(guild, member = null) {
  const visibleChannels = [];
  for (const c of guild.channels.cache.values()) {
    if (isManagedChannelType(c.type) && canMemberViewChannel(c, member, guild)) {
      visibleChannels.push(c);
    }
  }
  const containsPrivateData = visibleChannels.some((c) => !isChannelPubliclyVisible(c, guild));

  const channels = visibleChannels
    .map((c) => {
      const type = getChannelTypeLabel(c.type);
      const cat = c.parent ? c.parent.name : 'sans categorie';
      const opts = [];
      if (c.rateLimitPerUser > 0) opts.push('cooldown ' + c.rateLimitPerUser + 's');
      if (isSpoilerChannel(c)) opts.push('spoiler');
      if (c.nsfw) opts.push('NSFW');
      return (
        '#' +
        c.name +
        ' (' +
        type +
        ', categorie: ' +
        cat +
        (opts.length ? ', ' + opts.join(', ') : '') +
        ', id: ' +
        c.id +
        ')'
      );
    })
    .sort()
    .join('\n');

  return {
    ok: true,
    containsPrivateData,
    result: 'Salons du serveur "' + guild.name + '" :\n' + (channels || '(aucun)'),
  };
}

async function listRoles(guild) {
  const roles = guild.roles.cache
    .filter((r) => r.name !== '@everyone')
    .map((r) => {
      const color = r.hexColor === '#000000' ? 'sans couleur' : r.hexColor;
      return r.name + ' (couleur: ' + color + ', id: ' + r.id + ')';
    })
    .join('\n');

  return {
    ok: true,
    result: 'Roles du serveur "' + guild.name + '" :\n' + (roles || '(aucun)'),
  };
}

async function createChannel(args, guild, member, { mode, userText }) {
  const rawName = (args.name || '').toString().trim();
  if (!rawName) {
    return { ok: false, error: 'Il manque le nom du salon.' };
  }

  const typeRes = resolveChannelTypeInput(args.type);
  if (!typeRes.ok) {
    return { ok: false, error: typeRes.error };
  }

  const channelType = typeRes.type;
  const typeLabel = typeRes.label;
  const cleanName = isVoiceLikeChannelType(channelType)
    ? rawName.replace(/^#/, '').trim().slice(0, 100)
    : formatTextChannelName(rawName);
  if (!cleanName) {
    return { ok: false, error: 'Le nom du salon est invalide.' };
  }

  let parentId = null;
  if (args.category && String(args.category).trim()) {
    const explicitCatId = extractSnowflakeId(args.category);
    const explicitCat = findCategoryByName(guild, args.category);
    if (explicitCat && !canMemberViewChannel(explicitCat, member, guild)) {
      return { ok: false, error: 'Categorie introuvable.' };
    }
    if (explicitCatId && !explicitCat) {
      return { ok: false, error: 'Categorie introuvable (ID : ' + explicitCatId + ').' };
    }
    parentId = explicitCat
      ? explicitCat.id
      : findCategoryId(guild, args.category_hint, cleanName, member);
  } else {
    parentId = findCategoryId(guild, args.category_hint, cleanName, member);
  }
  const parentChannel = parentId ? guild.channels.cache.get(parentId) || null : null;

  const options = {
    name: cleanName,
    type: channelType,
  };

  if (parentId) options.parent = parentId;

  const summaryLines = [
    'Type : ' + typeLabel,
    'Categorie : ' + (parentChannel ? parentChannel.name : 'racine'),
  ];

  const cooldown = parseCooldownArg(args);
  if (cooldown > 0) {
    options.rateLimitPerUser = cooldown;
    summaryLines.push('Cooldown : ' + cooldown + 's');
  }

  const nsfw = parseOptionalBoolean(args.nsfw);
  if (nsfw === true) {
    options.nsfw = true;
    summaryLines.push('NSFW : active');
  }

  const spoiler = parseOptionalBoolean(args.spoiler);
  if (spoiler === true) {
    if (supportsTextProperties(channelType)) {
      summaryLines.push('Salon de spoiler : active');
    } else {
      summaryLines.push('Salon de spoiler : non supporte pour ' + typeLabel + ' (ignore)');
    }
  }

  if (
    supportsTextProperties(channelType) &&
    args.topic !== undefined &&
    String(args.topic).trim() !== ''
  ) {
    const topic = String(args.topic).trim().slice(0, 1024);
    options.topic = topic;
    summaryLines.push('Sujet : ' + topic);
  }

  const auth = authorizeAction({
    toolName: 'create_channel',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageChannels',
    targetChannel: parentChannel,
    title: 'Creer le salon #' + cleanName,
    summaryLines,
  });
  if (!auth.ok) return auth;

  let channel;
  try {
    channel = await guild.channels.create(options);
  } catch (err) {
    if (
      channelType === ChannelType.GuildAnnouncement ||
      channelType === ChannelType.GuildForum ||
      channelType === ChannelType.GuildStageVoice
    ) {
      return {
        ok: false,
        error:
          'Impossible de creer un salon de type "' +
          typeLabel +
          '" : ' +
          err.message +
          ' (ce type necessite souvent le mode Communaute active sur le serveur).',
      };
    }
    throw err;
  }

  const catName = channel.parent ? channel.parent.name : 'racine';
  const details = [];
  if (options.rateLimitPerUser) details.push('cooldown ' + options.rateLimitPerUser + 's');
  if (options.nsfw) details.push('NSFW active');
  if (options.topic) details.push('sujet: "' + options.topic + '"');

  if (spoiler === true) {
    if (supportsTextProperties(channelType)) {
      try {
        const nextFlags = new ChannelFlagsBitField(channel.flags || 0).add(
          ChannelFlags.IsSpoilerChannel
        );
        await channel.edit({ flags: nextFlags });
        details.push('salon de spoiler');
      } catch (err) {
        details.push('spoiler non applique (' + err.message + ')');
      }
    } else {
      details.push('salon de spoiler non supporte sur un salon ' + typeLabel);
    }
  }

  return {
    ok: true,
    createdChannelId: channel.id,
    undo: {
      kind: 'delete_channel',
      channelId: channel.id,
      label: `Supprimer le salon cree #${channel.name}`,
    },
    result:
      'Salon cree avec succes.\n' +
      'Nom : #' + channel.name + '\n' +
      'Type : ' + typeLabel + '\n' +
      'Categorie : ' + catName + '\n' +
      (details.length ? 'Options : ' + details.join(', ') : 'Options : aucune'),
  };
}

async function createRole(args, guild, member, { mode, userText }) {
  const name = (args.name || '').toString().trim();
  if (!name) {
    return { ok: false, error: 'Il manque le nom du role.' };
  }

  const cleanRoleName = name.slice(0, 100);
  const options = { name: cleanRoleName };
  const summaryLines = [];

  const explicitColor = findExplicitColorInText(userText);
  const finalColor = resolveColor(explicitColor, args.color, cleanRoleName);
  if (finalColor !== null && finalColor !== undefined) {
    options.colors = { primaryColor: finalColor };
    summaryLines.push('Couleur : ' + formatHexColor(finalColor));
  }

  const hoist = parseOptionalBoolean(args.hoist);
  if (hoist === true) {
    options.hoist = true;
    summaryLines.push('Affiche separement : oui');
  }
  const mentionable = parseOptionalBoolean(args.mentionable);
  if (mentionable === true) {
    options.mentionable = true;
    summaryLines.push('Mentionnable : oui');
  }

  const auth = authorizeAction({
    toolName: 'create_role',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageRoles',
    title: 'Creer le role "' + cleanRoleName + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const role = await guild.roles.create(options);

  const details = [];
  if (role.hexColor !== '#000000') details.push('couleur ' + role.hexColor);
  if (role.hoist) details.push('affiche separement');
  if (role.mentionable) details.push('mentionnable');

  return {
    ok: true,
    createdRoleId: role.id,
    undo: {
      kind: 'delete_role',
      roleId: role.id,
      label: `Supprimer le role cree "${role.name}"`,
    },
    result:
      'Role cree avec succes.\n' +
      'Nom : ' + role.name + '\n' +
      'ID : ' + role.id + '\n' +
      (details.length ? 'Options : ' + details.join(', ') : 'Options : aucune'),
  };
}

async function modifyChannel(args, guild, member, { mode, userText }) {
  const channelName = (args.channel || '').toString().trim().replace(/^#/, '');
  if (!channelName) {
    return { ok: false, error: 'Il manque le nom du salon a modifier.' };
  }

  const channel = findManagedChannelByName(guild, channelName);
  if (!channel || !canMemberViewChannel(channel, member, guild)) {
    return { ok: false, error: 'Salon introuvable : #' + channelName };
  }

  const protection = antiNuke.checkProtectedChannel(channel, guild, { actionLogs, member });
  if (protection.protected) {
    return {
      ok: false,
      protectedChannel: true,
      error: '🛡️ Modification interdite : ' + protection.reason,
    };
  }

  const updates = {};
  const summaryLines = [];

  if (args.new_name) {
    const cleanName = isVoiceLikeChannelType(channel.type)
      ? String(args.new_name).replace(/^#/, '').trim().slice(0, 100)
      : formatTextChannelName(args.new_name);
    if (cleanName) {
      updates.name = cleanName;
      summaryLines.push('Nouveau nom : #' + cleanName);
    }
  }

  if (args.type !== undefined && String(args.type).trim() !== '') {
    const typeRes = resolveChannelTypeInput(args.type);
    if (!typeRes.ok) {
      return { ok: false, error: typeRes.error };
    }
    const targetConvertible =
      typeRes.type === ChannelType.GuildText ||
      typeRes.type === ChannelType.GuildAnnouncement;
    const sourceConvertible =
      channel.type === ChannelType.GuildText ||
      channel.type === ChannelType.GuildAnnouncement;
    if (!targetConvertible || !sourceConvertible) {
      return {
        ok: false,
        error: 'Discord permet uniquement de convertir le type entre texte et annonce.',
      };
    }
    updates.type = typeRes.type;
    summaryLines.push('Type : ' + typeRes.label);
  }

  if (args.category !== undefined && String(args.category).trim() !== '') {
    const targetCat = findCategoryByName(guild, args.category);
    if (!targetCat || !canMemberViewChannel(targetCat, member, guild)) {
      return { ok: false, error: 'Categorie introuvable : ' + args.category };
    }
    updates.parent = targetCat.id;
    summaryLines.push('Categorie : ' + targetCat.name);
  }

  const cooldown = parseCooldownArg(args);
  if (cooldown !== undefined) {
    updates.rateLimitPerUser = cooldown;
    summaryLines.push('Cooldown : ' + (cooldown === 0 ? 'desactive' : cooldown + 's'));
  }

  const nsfw = parseOptionalBoolean(args.nsfw);
  if (nsfw !== undefined) {
    updates.nsfw = nsfw;
    summaryLines.push('NSFW : ' + (nsfw ? 'active' : 'desactive'));
  }

  const spoiler = parseOptionalBoolean(args.spoiler);
  if (spoiler !== undefined) {
    if (!supportsTextProperties(channel.type)) {
      return {
        ok: false,
        error:
          'L option salon de spoiler est disponible uniquement sur les salons texte, annonce et forum.',
      };
    }
    const nextFlags = new ChannelFlagsBitField(channel.flags || 0);
    if (spoiler) {
      nextFlags.add(ChannelFlags.IsSpoilerChannel);
    } else {
      nextFlags.remove(ChannelFlags.IsSpoilerChannel);
    }
    updates.flags = nextFlags;
    summaryLines.push('Salon de spoiler : ' + (spoiler ? 'active' : 'desactive'));
  }

  if (args.topic !== undefined && supportsTextProperties(channel.type)) {
    const topic = String(args.topic).slice(0, 1024);
    updates.topic = topic;
    summaryLines.push('Sujet : ' + (topic || '(vide)'));
  }

  if (Object.keys(updates).length === 0) {
    return { ok: false, error: 'Aucune modification demandee.' };
  }

  const auth = authorizeAction({
    toolName: 'modify_channel',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageChannels',
    targetChannel: channel,
    title: 'Modifier le salon #' + channel.name,
    summaryLines,
  });
  if (!auth.ok) return auth;

  const prevState = {};
  if (updates.name !== undefined) prevState.name = channel.name;
  if (updates.type !== undefined) prevState.type = channel.type;
  if (updates.parent !== undefined) prevState.parent = channel.parentId ?? null;
  if (updates.rateLimitPerUser !== undefined) prevState.rateLimitPerUser = channel.rateLimitPerUser ?? 0;
  if (updates.nsfw !== undefined) prevState.nsfw = Boolean(channel.nsfw);
  if (updates.flags !== undefined) prevState.flags = channel.flags ? channel.flags.bitfield ?? channel.flags : 0;
  if (updates.topic !== undefined) prevState.topic = channel.topic ?? null;

  await channel.edit(updates);

  return {
    ok: true,
    undo: {
      kind: 'restore_channel',
      channelId: channel.id,
      prevState,
      label: `Restaurer le salon #${prevState.name || channel.name}`,
    },
    result:
      'Salon #' +
      channel.name +
      ' modifie avec succes.\nModifications : ' +
      summaryLines.join(', '),
  };
}

async function modifyRoleDisplay(args, guild, member, { mode, userText }) {
  const roleName = (args.role || '').toString().trim();
  if (!roleName) {
    return { ok: false, error: 'Il manque le nom du role a modifier.' };
  }

  const role = findRoleByName(guild, roleName);
  if (!role) {
    return { ok: false, error: 'Role introuvable : ' + roleName };
  }

  const updates = {};
  const summaryLines = [];

  if (args.new_name) {
    const cleanNewName = String(args.new_name).trim().slice(0, 100);
    if (cleanNewName) {
      updates.name = cleanNewName;
      summaryLines.push('Nouveau nom : ' + cleanNewName);
    }
  }

  const explicitColor = findExplicitColorInText(userText);
  if (args.color || explicitColor !== null) {
    const finalColor = resolveColor(explicitColor, args.color, roleName);
    if (finalColor !== null && finalColor !== undefined) {
      updates.colors = { primaryColor: finalColor };
      summaryLines.push('Couleur : ' + formatHexColor(finalColor));
    }
  }

  const hoist = parseOptionalBoolean(args.hoist);
  if (hoist !== undefined) {
    updates.hoist = hoist;
    summaryLines.push('Affiche separement : ' + (hoist ? 'oui' : 'non'));
  }

  const mentionable = parseOptionalBoolean(args.mentionable);
  if (mentionable !== undefined) {
    updates.mentionable = mentionable;
    summaryLines.push('Mentionnable : ' + (mentionable ? 'oui' : 'non'));
  }

  if (Object.keys(updates).length === 0) {
    return { ok: false, error: 'Aucune modification demandee.' };
  }

  const auth = authorizeAction({
    toolName: 'modify_role_display',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageRoles',
    targetRole: role,
    title: 'Modifier l apparence du role "' + role.name + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const prevState = {};
  if (updates.name !== undefined) prevState.name = role.name;
  if (updates.colors !== undefined) prevState.colors = { primaryColor: role.color ?? 0 };
  if (updates.hoist !== undefined) prevState.hoist = Boolean(role.hoist);
  if (updates.mentionable !== undefined) prevState.mentionable = Boolean(role.mentionable);

  await role.edit(updates);

  return {
    ok: true,
    undo: {
      kind: 'restore_role',
      roleId: role.id,
      prevState,
      label: `Restaurer l apparence du role "${prevState.name || role.name}"`,
    },
    result:
      'Role "' +
      role.name +
      '" (apparence) modifie avec succes.\nModifications : ' +
      summaryLines.join(', '),
  };
}

async function modifyRolePerm(args, guild, member, { mode, userText }) {
  const roleName = (args.role || '').toString().trim();
  if (!roleName) {
    return { ok: false, error: 'Il manque le nom du role a modifier.' };
  }

  const role = findRoleByName(guild, roleName);
  if (!role) {
    return { ok: false, error: 'Role introuvable : ' + roleName };
  }

  const addFlags = [...new Set(parsePermissionFlags(args.add))];
  const removeFlags = [...new Set(parsePermissionFlags(args.remove))];

  if (addFlags.length === 0 && removeFlags.length === 0) {
    return {
      ok: false,
      error:
        'Aucune permission valide fournie. Utilise les noms exacts (ex: ManageMessages, KickMembers).',
    };
  }

  const requestedPermFlags = [...new Set([...addFlags, ...removeFlags])];
  const summaryLines = [];
  if (addFlags.length) summaryLines.push('Ajouter : ' + addFlags.join(', '));
  if (removeFlags.length) summaryLines.push('Retirer : ' + removeFlags.join(', '));

  const auth = authorizeAction({
    toolName: 'modify_role_perm',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageRoles',
    targetRole: role,
    requestedPermFlags,
    title: 'Modifier les permissions du role "' + role.name + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const prevPermissions = new PermissionsBitField(role.permissions).bitfield;
  const nextPermissions = new PermissionsBitField(role.permissions);
  if (addFlags.length) nextPermissions.add(addFlags);
  if (removeFlags.length) nextPermissions.remove(removeFlags);

  await role.edit({ permissions: nextPermissions });

  const changes = [];
  if (addFlags.length) changes.push('ajoutees: ' + addFlags.join(', '));
  if (removeFlags.length) changes.push('retirees: ' + removeFlags.join(', '));

  return {
    ok: true,
    undo: {
      kind: 'restore_role',
      roleId: role.id,
      prevState: { permissions: prevPermissions },
      label: `Restaurer les permissions du role "${role.name}"`,
    },
    result: 'Permissions du role "' + role.name + '" modifiees.\n' + changes.join('\n'),
  };
}

async function deleteChannel(args, guild, member, { mode, userText, confirmed = false }) {
  const channelName = (args.channel || '').toString().trim().replace(/^#/, '');
  if (!channelName) {
    return { ok: false, error: 'Il manque le nom du salon a supprimer.' };
  }

  const channel = findManagedChannelByName(guild, channelName);

  if (!channel || !canMemberViewChannel(channel, member, guild)) {
    return { ok: false, error: 'Salon introuvable : #' + channelName };
  }

  const protection = antiNuke.checkProtectedChannel(channel, guild, { actionLogs, member });
  if (protection.protected) {
    return {
      ok: false,
      protectedChannel: true,
      error: '🛡️ Suppression interdite : ' + protection.reason,
    };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageChannels',
    targetChannel: channel,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermission: 'ManageChannels',
    targetChannel: channel,
  });
  const typeLabel = getChannelTypeLabel(channel.type);
  const onboardingRefs = await findOnboardingAndWelcomeReferences(guild, { channelId: channel.id });
  const autoModRefs = await findAutoModReferences(guild, { channelId: channel.id });
  const eventRefs = await findScheduledEventReferences(guild, { channelId: channel.id });
  const crossRefs = [...new Set([...onboardingRefs, ...autoModRefs, ...eventRefs])];
  const refWarningLine =
    crossRefs.length > 0
      ? '⚠️ Attention : ce salon est actuellement utilise dans : ' + crossRefs.join(', ') + '.'
      : null;

  if (!memberCheck.authorized) {
    if (confirmed) {
      return { ok: false, error: memberCheck.reason };
    }
    const summaryLines = [
      'Salon : #' + channel.name + ' (' + typeLabel + ')',
      'Categorie actuelle : ' + (channel.parent ? channel.parent.name : 'racine'),
      ...(refWarningLine ? [refWarningLine] : []),
      'Sans validation par un membre autorise, la demande expirera sans modifier le salon.',
    ];
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'permission_delete',
        toolName: 'delete_channel',
        args: { ...args, channel: channel.name },
        userText,
        mode,
        title: 'Supprimer le salon #' + channel.name,
        summaryLines,
        requiredPermission: 'ManageChannels',
        requiredPermissionLabel: getPermissionLabel('ManageChannels'),
        targetChannelId: channel.id,
        targetRoleId: null,
        requestedPermFlags: [],
        reason: memberCheck.reason,
        onTimeoutAction: 'ignore',
      },
    };
  }

  if (!confirmed) {
    const summaryLines = [
      'Salon : #' + channel.name + ' (' + typeLabel + ')',
      'Categorie actuelle : ' + (channel.parent ? channel.parent.name : 'racine'),
      ...(refWarningLine ? [refWarningLine] : []),
      'Sans confirmation dans 30s, le salon sera deplace dans la categorie "archivée" et masque pour tout le monde.',
    ];
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'confirm_delete',
        toolName: 'delete_channel',
        args: { ...args, channel: channel.name },
        userText,
        mode,
        title: 'Supprimer le salon #' + channel.name,
        summaryLines,
        requiredPermission: 'ManageChannels',
        requiredPermissionLabel: getPermissionLabel('ManageChannels'),
        targetChannelId: channel.id,
        targetRoleId: null,
        requestedPermFlags: [],
        reason: 'Confirmation obligatoire avant suppression definitive.',
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS,
        onTimeoutAction: 'archive_channel',
      },
    };
  }

  const deletedName = channel.name;
  const deletedId = channel.id;
  const deletedSnapshot = {
    name: channel.name,
    type: channel.type,
    parent: channel.parentId ?? null,
    topic: channel.topic ?? undefined,
    nsfw: Boolean(channel.nsfw),
    rateLimitPerUser: channel.rateLimitPerUser ?? 0,
    permissionOverwrites: channel.permissionOverwrites?.cache
      ? Array.from(channel.permissionOverwrites.cache.values()).map((ow) => ({
          id: ow.id,
          type: ow.type,
          allow: ow.allow?.bitfield ?? 0n,
          deny: ow.deny?.bitfield ?? 0n,
        }))
      : [],
  };
  await channel.delete('Suppression confirmee via CIVIS');

  return {
    ok: true,
    result:
      'Salon #' +
      deletedName +
      ' supprime avec succes.' +
      (crossRefs.length > 0
        ? '\n⚠️ Ce salon etait reference dans : ' + crossRefs.join(', ') + '.'
        : ''),
    deletedChannelId: deletedId,
    undo: {
      kind: 'recreate_channel',
      snapshot: deletedSnapshot,
      label: `Recreer le salon supprime #${deletedName}`,
    },
  };
}

async function deleteRole(args, guild, member, { mode, userText, confirmed = false }) {
  const roleName = (args.role || '').toString().trim();
  if (!roleName) {
    return { ok: false, error: 'Il manque le nom du role a supprimer.' };
  }

  const role = findRoleByName(guild, roleName);
  if (!role) {
    return { ok: false, error: 'Role introuvable : ' + roleName };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageRoles',
    targetRole: role,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermission: 'ManageRoles',
    targetRole: role,
  });
  const onboardingRefs = await findOnboardingAndWelcomeReferences(guild, { roleId: role.id });
  const autoModRefs = await findAutoModReferences(guild, { roleId: role.id });
  const crossRefs = [...new Set([...onboardingRefs, ...autoModRefs])];
  const refWarningLine =
    crossRefs.length > 0
      ? '⚠️ Attention : ce role est actuellement attribue/utilise dans : ' + crossRefs.join(', ') + '.'
      : null;

  if (!memberCheck.authorized) {
    if (confirmed) {
      return { ok: false, error: memberCheck.reason };
    }
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'permission_delete',
        toolName: 'delete_role',
        args: { ...args, role: role.name },
        userText,
        mode,
        title: 'Supprimer le role "' + role.name + '"',
        summaryLines: [
          'Role : ' + role.name,
          'Couleur : ' + (role.hexColor === '#000000' ? 'aucune' : role.hexColor),
          ...(refWarningLine ? [refWarningLine] : []),
          'Sans validation par un membre autorise, la demande expirera sans modifier le role.',
        ],
        requiredPermission: 'ManageRoles',
        requiredPermissionLabel: getPermissionLabel('ManageRoles'),
        targetChannelId: null,
        targetRoleId: role.id,
        requestedPermFlags: [],
        reason: memberCheck.reason,
        onTimeoutAction: 'ignore',
      },
    };
  }

  if (!confirmed) {
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'confirm_delete',
        toolName: 'delete_role',
        args: { ...args, role: role.name },
        userText,
        mode,
        title: 'Supprimer le role "' + role.name + '"',
        summaryLines: [
          'Role : ' + role.name,
          'Couleur : ' + (role.hexColor === '#000000' ? 'aucune' : role.hexColor),
          ...(refWarningLine ? [refWarningLine] : []),
          'Sans confirmation dans 30s, le role sera mis en quarantaine ([Archivé], permissions retirees, non affiche separement, non mentionnable).',
        ],
        requiredPermission: 'ManageRoles',
        requiredPermissionLabel: getPermissionLabel('ManageRoles'),
        targetChannelId: null,
        targetRoleId: role.id,
        requestedPermFlags: [],
        reason: 'Confirmation obligatoire avant suppression definitive.',
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS,
        onTimeoutAction: 'archive_role',
      },
    };
  }

  const deletedName = role.name;
  const deletedRoleSnapshot = {
    name: role.name,
    colors: role.color ? { primaryColor: role.color } : undefined,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
    permissions: role.permissions ? new PermissionsBitField(role.permissions).bitfield : 0n,
  };
  await role.delete('Suppression confirmee via CIVIS');

  return {
    ok: true,
    result:
      'Role "' +
      deletedName +
      '" supprime avec succes.' +
      (crossRefs.length > 0
        ? '\n⚠️ Ce role etait reference dans : ' + crossRefs.join(', ') + '.'
        : ''),
    undo: {
      kind: 'recreate_role',
      snapshot: deletedRoleSnapshot,
      label: `Recreer le role supprime "${deletedName}"`,
    },
  };
}

async function archiveChannelTool(args, guild, member, { mode, userText }) {
  const channelName = (args.channel || '').toString().trim().replace(/^#/, '');
  if (!channelName) {
    return { ok: false, error: 'Il manque le nom du salon a archiver.' };
  }

  const channel = findManagedChannelByName(guild, channelName);

  if (!channel || !canMemberViewChannel(channel, member, guild)) {
    return { ok: false, error: 'Salon introuvable : #' + channelName };
  }

  const protection = antiNuke.checkProtectedChannel(channel, guild, { actionLogs, member });
  if (protection.protected) {
    return {
      ok: false,
      protectedChannel: true,
      error: '🛡️ Archivage interdit : ' + protection.reason,
    };
  }

  const onboardingRefs = await findOnboardingAndWelcomeReferences(guild, { channelId: channel.id });
  const autoModRefs = await findAutoModReferences(guild, { channelId: channel.id });
  const eventRefs = await findScheduledEventReferences(guild, { channelId: channel.id });
  const crossRefs = [...new Set([...onboardingRefs, ...autoModRefs, ...eventRefs])];
  const auth = authorizeAction({
    toolName: 'archive_channel',
    args: { ...args, channel: channel.name },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageChannels',
    targetChannel: channel,
    title: 'Archiver le salon #' + channel.name,
    summaryLines: [
      'Salon : #' + channel.name,
      'Action : deplacer dans la categorie "archivée" et masquer pour tout le monde',
      ...(crossRefs.length > 0
        ? ['⚠️ Attention : ce salon est actuellement utilise dans : ' + crossRefs.join(', ') + '.']
        : []),
    ],
  });
  if (!auth.ok) return auth;

  const archiveRes = await archiveChannel(guild, channel.id);
  if (archiveRes.ok && crossRefs.length > 0) {
    archiveRes.result +=
      '\n⚠️ Ce salon est reference dans : ' +
      crossRefs.join(', ') +
      ' (pense a le retirer si besoin).';
  }
  return archiveRes;
}

async function archiveRoleTool(args, guild, member, { mode, userText }) {
  const roleName = (args.role || '').toString().trim();
  if (!roleName) {
    return { ok: false, error: 'Il manque le nom du role a archiver.' };
  }

  const role = findRoleByName(guild, roleName);
  if (!role) {
    return { ok: false, error: 'Role introuvable : ' + roleName };
  }

  const onboardingRefs = await findOnboardingAndWelcomeReferences(guild, { roleId: role.id });
  const autoModRefs = await findAutoModReferences(guild, { roleId: role.id });
  const crossRefs = [...new Set([...onboardingRefs, ...autoModRefs])];
  const auth = authorizeAction({
    toolName: 'archive_role',
    args: { ...args, role: role.name },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageRoles',
    targetRole: role,
    title: 'Archiver le role "' + role.name + '"',
    summaryLines: [
      'Role : ' + role.name,
      'Action : renommer [Archivé], retirer les permissions, desactiver hoist et mentionable',
      ...(crossRefs.length > 0
        ? ['⚠️ Attention : ce role est actuellement attribue/utilise dans : ' + crossRefs.join(', ') + '.']
        : []),
    ],
  });
  if (!auth.ok) return auth;

  const archiveRes = await archiveRole(guild, role.id);
  if (archiveRes.ok && crossRefs.length > 0) {
    archiveRes.result +=
      '\n⚠️ Ce role est reference dans : ' +
      crossRefs.join(', ') +
      ' (pense a le retirer si besoin).';
  }
  return archiveRes;
}

async function archiveChannel(guild, channelId) {
  const channel = guild?.channels?.cache?.get(channelId);
  if (!channel) {
    return { ok: false, error: 'Le salon a archiver est introuvable.' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageChannels',
    targetChannel: channel,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const me = guild.members.me;
  const canEditOverwrites = Boolean(
    me?.permissions?.has(PermissionsBitField.Flags.Administrator) ||
      me?.permissions?.has(PermissionsBitField.Flags.ManageRoles)
  );

  const hiddenOverwrites = [
    { id: guild.id, deny: [PermissionsBitField.Flags.ViewChannel] },
    {
      id: me.id,
      allow: [
        PermissionsBitField.Flags.ViewChannel,
        PermissionsBitField.Flags.ManageChannels,
      ],
    },
  ];

  const categories = guild.channels.cache.filter(
    (c) => c.type === ChannelType.GuildCategory
  );
  let archiveCategory =
    categories.find((c) => normalizeText(c.name) === 'archivee') ||
    categories.find((c) =>
      ['archivees', 'archive', 'archives'].includes(normalizeText(c.name))
    );

  if (!archiveCategory) {
    const catOptions = {
      name: 'archivée',
      type: ChannelType.GuildCategory,
    };
    if (canEditOverwrites) {
      catOptions.permissionOverwrites = hiddenOverwrites;
    }
    archiveCategory = await guild.channels.create(catOptions);
  }

  const prevParentId = channel.parentId ?? null;
  const prevOverwrites = channel.permissionOverwrites?.cache
    ? Array.from(channel.permissionOverwrites.cache.values()).map((ow) => ({
        id: ow.id,
        type: ow.type,
        allow: ow.allow?.bitfield ?? 0n,
        deny: ow.deny?.bitfield ?? 0n,
      }))
    : null;

  const editPayload = { parent: archiveCategory.id };
  if (canEditOverwrites) {
    editPayload.permissionOverwrites = hiddenOverwrites;
  }
  await channel.edit(editPayload);

  return {
    ok: true,
    hidden: canEditOverwrites,
    categoryName: archiveCategory.name,
    undo: {
      kind: 'restore_channel',
      channelId: channel.id,
      prevState: {
        parent: prevParentId,
        ...(canEditOverwrites && prevOverwrites ? { permissionOverwrites: prevOverwrites } : {}),
      },
      label: `Desarchiver le salon #${channel.name}`,
    },
    result: canEditOverwrites
      ? 'Salon #' +
        channel.name +
        ' deplace dans la categorie "' +
        archiveCategory.name +
        '" et masque pour tout le monde.'
      : 'Salon #' +
        channel.name +
        ' deplace dans la categorie "' +
        archiveCategory.name +
        '" (permission ManageRoles manquante sur le bot pour masquer la visibilite).',
  };
}

async function archiveRole(guild, roleId) {
  const role = guild?.roles?.cache?.get(roleId);
  if (!role) {
    return { ok: false, error: 'Le role a archiver est introuvable.' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageRoles',
    targetRole: role,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const archivedName = role.name.startsWith(ARCHIVED_ROLE_PREFIX)
    ? role.name.slice(0, 100)
    : (ARCHIVED_ROLE_PREFIX + role.name).slice(0, 100);

  const me = guild.members.me;
  const botIsAdmin = Boolean(me?.permissions?.has(PermissionsBitField.Flags.Administrator));

  let nextPermissions;
  const unremovablePerms = [];

  if (botIsAdmin) {
    nextPermissions = new PermissionsBitField(0n);
  } else {
    const currentFlags = role.permissions.toArray();
    const removable = [];
    for (const flag of currentFlags) {
      if (me?.permissions?.has(PermissionsBitField.Flags[flag])) {
        removable.push(flag);
      } else {
        unremovablePerms.push(flag);
      }
    }
    nextPermissions = new PermissionsBitField(role.permissions);
    if (removable.length > 0) {
      nextPermissions.remove(removable);
    }
  }

  const prevRoleState = {
    name: role.name,
    permissions: role.permissions ? new PermissionsBitField(role.permissions).bitfield : 0n,
    hoist: Boolean(role.hoist),
    mentionable: Boolean(role.mentionable),
  };

  await role.edit({
    name: archivedName,
    permissions: nextPermissions,
    hoist: false,
    mentionable: false,
  });

  return {
    ok: true,
    archivedName,
    unremovablePerms,
    undo: {
      kind: 'restore_role',
      roleId: role.id,
      prevState: prevRoleState,
      label: `Desarchiver le role "${prevRoleState.name}"`,
    },
    result:
      unremovablePerms.length > 0
        ? 'Role mis en quarantaine sous "' +
          archivedName +
          '" (affichage et mention desactives ; permissions non retirables faute de droits du bot : ' +
          unremovablePerms.join(', ') +
          ').'
        : 'Role mis en quarantaine sous "' +
          archivedName +
          '" (permissions retirees, non affiche separement, non mentionnable).',
  };
}

async function createCategory(args, guild, member, { mode, userText }) {
  const rawName = (args.name || '').toString().trim();
  if (!rawName) {
    return { ok: false, error: 'Il manque le nom de la categorie.' };
  }

  const cleanName = rawName.slice(0, 100);
  const auth = authorizeAction({
    toolName: 'create_category',
    args: { ...args, name: cleanName },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageChannels',
    title: 'Creer la categorie "' + cleanName + '"',
    summaryLines: ['Nom : ' + cleanName],
  });
  if (!auth.ok) return auth;

  const existing = guild.channels.cache.find(
    (c) =>
      c.type === ChannelType.GuildCategory &&
      normalizeText(c.name) === normalizeText(cleanName)
  );
  if (existing) {
    return {
      ok: true,
      reused: true,
      categoryId: existing.id,
      result: 'Categorie "' + existing.name + '" deja existante (reutilisee).',
    };
  }

  const cat = await guild.channels.create({
    name: cleanName,
    type: ChannelType.GuildCategory,
  });

  return {
    ok: true,
    categoryId: cat.id,
    undo: {
      kind: 'delete_channel',
      channelId: cat.id,
      label: `Supprimer la categorie creee "${cat.name}"`,
    },
    result: 'Categorie "' + cat.name + '" creee avec succes.',
  };
}

async function applyChannelPermissionOverwrite(
  targetChan,
  { targetRoleId, overwriteObj, protectBotAccess, botId }
) {
  if (protectBotAccess && botId) {
    await targetChan.permissionOverwrites.edit(botId, {
      ViewChannel: true,
      ManageChannels: true,
    });
  }
  await targetChan.permissionOverwrites.edit(targetRoleId, overwriteObj);
}

async function setChannelPermissions(args, guild, member, { mode, userText }) {
  const rawChannelVal =
    args.channel !== undefined && String(args.channel).trim() !== ''
      ? String(args.channel).trim()
      : args.category !== undefined && String(args.category).trim() !== ''
        ? String(args.category).trim()
        : '';

  const hasHashPrefix = rawChannelVal.startsWith('#');
  const channelName = rawChannelVal.replace(/^#/, '').trim();
  if (!channelName) {
    return { ok: false, error: 'Il manque le nom du salon ou de la categorie.' };
  }

  let targetType = null;
  if (!args.channel && args.category) {
    targetType = 'category';
  } else if (args.target_type) {
    const normType = normalizeText(args.target_type);
    if (normType === 'category' || normType === 'categorie') {
      targetType = 'category';
    } else if (normType === 'channel' || normType === 'salon') {
      targetType = 'channel';
    }
  }

  const targetId = extractSnowflakeId(rawChannelVal);
  let matchedCategory = null;
  let matchedChannel = null;
  if (targetId) {
    const byId = guild.channels.cache.get(targetId);
    if (byId) {
      if (byId.type === ChannelType.GuildCategory) matchedCategory = byId;
      else if (isManagedChannelType(byId.type)) matchedChannel = byId;
    }
  } else {
    const sanitized = sanitizeChannelName(channelName);
    const normalizedTarget = normalizeText(channelName);
    const matchesTargetName = (c) =>
      c.name.toLowerCase() === channelName.toLowerCase() ||
      (sanitized && c.name.toLowerCase() === sanitized) ||
      normalizeText(c.name) === normalizedTarget;

    matchedCategory = guild.channels.cache.find(
      (c) => c.type === ChannelType.GuildCategory && matchesTargetName(c)
    );
    matchedChannel = findManagedChannelByName(guild, channelName);
  }

  let channel = null;
  if (targetType === 'category') {
    if (!matchedCategory) {
      return { ok: false, error: 'Categorie introuvable : ' + channelName };
    }
    channel = matchedCategory;
  } else if (targetType === 'channel') {
    if (!matchedChannel) {
      return { ok: false, error: 'Salon introuvable : #' + channelName };
    }
    channel = matchedChannel;
  } else if (matchedCategory && matchedChannel) {
    if (hasHashPrefix) {
      channel = matchedChannel;
    } else if (matchedCategory.name === channelName && matchedChannel.name !== channelName) {
      channel = matchedCategory;
    } else if (/\bcategor(?:ie|y)\b/.test(normalizeText(userText || ''))) {
      channel = matchedCategory;
    } else {
      channel = matchedChannel;
    }
  } else {
    channel = matchedCategory || matchedChannel || null;
  }

  if (!channel || !canMemberViewChannel(channel, member, guild)) {
    return { ok: false, error: 'Salon ou categorie introuvable : ' + channelName };
  }

  const roleName = (args.role || '').toString().trim();
  if (!roleName) {
    return { ok: false, error: 'Il manque le nom du role cible.' };
  }

  const normalizedRole = normalizeText(roleName);
  const roleSnowflake = extractSnowflakeId(roleName);
  let targetRole = null;
  let targetRoleId;
  let roleLabel;
  if (
    normalizedRole === '@everyone' ||
    normalizedRole === 'everyone' ||
    (roleSnowflake && roleSnowflake === guild.id)
  ) {
    targetRoleId = guild.id;
    roleLabel = '@everyone';
  } else {
    const role = findRoleByName(guild, roleName);
    if (!role) {
      return { ok: false, error: 'Role introuvable : ' + roleName };
    }
    targetRole = role;
    targetRoleId = role.id;
    roleLabel = role.name;
  }

  const allowFlags = [...new Set(parsePermissionFlags(args.allow))];
  const denyFlags = [...new Set(parsePermissionFlags(args.deny))];
  const resetFlags = [...new Set(parsePermissionFlags(args.reset))];

  if (allowFlags.length === 0 && denyFlags.length === 0 && resetFlags.length === 0) {
    return {
      ok: false,
      error:
        'Aucune permission valide fournie (ex: ViewChannel, SendMessages, Connect).',
    };
  }

  const isCategory = channel.type === ChannelType.GuildCategory;
  if (!isCategory) {
    const protection = antiNuke.checkProtectedChannel(channel, guild, { actionLogs, member });
    if (protection.protected) {
      return {
        ok: false,
        protectedChannel: true,
        error: '🛡️ Modification de permissions interdite : ' + protection.reason,
      };
    }
  }
  const syncChildren = isCategory && args.sync_children !== false;
  const childChannels = isCategory
    ? Array.from(guild.channels.cache.values()).filter(
        (c) => c.parentId === channel.id && isManagedChannelType(c.type)
      )
    : [];

  const requestedPermFlags = [...new Set([...allowFlags, ...denyFlags, ...resetFlags])];
  const channelLabel = isCategory
    ? 'la categorie "' + channel.name + '"'
    : '#' + channel.name;

  const summaryLines = ['Cible : ' + channelLabel, 'Role : ' + roleLabel];
  if (isCategory) {
    if (syncChildren && childChannels.length > 0) {
      summaryLines.push('Synchronisation : ' + childChannels.length + ' salon(s) de la categorie');
    } else if (!syncChildren) {
      summaryLines.push('Synchronisation : categorie seule');
    }
  }
  if (allowFlags.length) summaryLines.push('Autoriser : ' + allowFlags.join(', '));
  if (denyFlags.length) summaryLines.push('Refuser : ' + denyFlags.join(', '));
  if (resetFlags.length) summaryLines.push('Reinitialiser : ' + resetFlags.join(', '));

  const normalizedArgs = {
    ...args,
    channel: targetId ? channel.id : channel.name,
    target_type: isCategory ? 'category' : 'channel',
    role: roleSnowflake && targetRoleId !== guild.id ? targetRoleId : roleLabel,
  };
  delete normalizedArgs.category;

  const auth = authorizeAction({
    toolName: 'set_channel_permissions',
    args: normalizedArgs,
    userText,
    mode,
    guild,
    member,
    requiredPermissions: ['ManageChannels', 'ManageRoles'],
    targetChannel: channel,
    targetRole,
    requestedPermFlags,
    allowManagedRoles: true,
    title: 'Modifier les permissions de ' + channelLabel + ' pour ' + roleLabel,
    summaryLines,
  });
  if (!auth.ok) return auth;

  const overwriteObj = {};
  for (const flag of resetFlags) overwriteObj[flag] = null;
  for (const flag of allowFlags) overwriteObj[flag] = true;
  for (const flag of denyFlags) overwriteObj[flag] = false;

  const me = guild.members.me;
  const protectBotAccess = Boolean(
    targetRoleId === guild.id &&
      denyFlags.includes('ViewChannel') &&
      me?.id &&
      !me.permissions.has(PermissionsBitField.Flags.Administrator)
  );

  const captureOverwrite = (targetChan) => {
    const existingOw = targetChan?.permissionOverwrites?.cache?.get?.(targetRoleId);
    return {
      channelId: targetChan.id,
      targetRoleId,
      existed: Boolean(existingOw),
      allow: existingOw?.allow?.bitfield ?? 0n,
      deny: existingOw?.deny?.bitfield ?? 0n,
      type: existingOw?.type ?? 0,
    };
  };

  const undoOverwrites = [captureOverwrite(channel)];

  await applyChannelPermissionOverwrite(channel, {
    targetRoleId,
    overwriteObj,
    protectBotAccess,
    botId: me?.id,
  });

  let syncedCount = 0;
  const skippedChildren = [];

  if (syncChildren && childChannels.length > 0) {
    for (const child of childChannels) {
      const childProtection = antiNuke.checkProtectedChannel(child, guild, {
        actionLogs,
        member,
      });
      if (childProtection.protected) {
        skippedChildren.push('#' + child.name + ' (protege)');
        continue;
      }

      if (typeof child.permissionOverwrites?.edit !== 'function') {
        skippedChildren.push('#' + child.name);
        continue;
      }

      const childBotCheck = checkBotPermissions({
        guild,
        requiredPermissions: ['ManageChannels', 'ManageRoles'],
        targetChannel: child,
        targetRole,
        requestedPermFlags,
        allowManagedRoles: true,
      });
      const childMemberCheck = checkMemberAuthorization({
        guild,
        member,
        requiredPermissions: ['ManageChannels', 'ManageRoles'],
        targetChannel: child,
        targetRole,
        requestedPermFlags,
      });

      if (!childBotCheck.ok || !childMemberCheck.authorized) {
        skippedChildren.push('#' + child.name);
        continue;
      }

      try {
        const prevChildOw = captureOverwrite(child);
        await applyChannelPermissionOverwrite(child, {
          targetRoleId,
          overwriteObj,
          protectBotAccess,
          botId: me?.id,
        });
        undoOverwrites.push(prevChildOw);
        syncedCount += 1;
      } catch (err) {
        console.error(
          '[tool-executor] Erreur sync salon #' + child.name + ' :',
          err.message
        );
        skippedChildren.push('#' + child.name);
      }
    }
  }

  const details = [];
  if (allowFlags.length) details.push('autorisees: ' + allowFlags.join(', '));
  if (denyFlags.length) details.push('refusees: ' + denyFlags.join(', '));
  if (resetFlags.length) details.push('reinitialisees: ' + resetFlags.join(', '));

  let syncNote = '';
  if (isCategory) {
    if (syncChildren && childChannels.length > 0) {
      if (syncedCount > 0) {
        syncNote += ' et synchronisees sur ' + syncedCount + ' salon(s)';
      }
      if (skippedChildren.length > 0) {
        syncNote += ' (non synchronises : ' + skippedChildren.join(', ') + ')';
      }
    } else if (!syncChildren) {
      syncNote = ' (categorie seule, salons non synchronises)';
    }
  }

  return {
    ok: true,
    isCategory,
    syncedCount,
    skippedChildren,
    undo: {
      kind: 'restore_overwrites',
      entries: undoOverwrites,
      label: `Restaurer les permissions de ${channelLabel} pour ${roleLabel}`,
    },
    result:
      'Permissions mises a jour sur ' +
      channelLabel +
      ' pour ' +
      roleLabel +
      syncNote +
      ' (' +
      details.join(' ; ') +
      ').',
  };
}

function findCategoryByName(guild, categoryName) {
  if (!guild?.channels?.cache) return null;
  const catId = extractSnowflakeId(categoryName);
  if (catId) {
    const byId = guild.channels.cache.get(catId);
    return byId && byId.type === ChannelType.GuildCategory ? byId : null;
  }
  const target = normalizeText(categoryName);
  if (!target) return null;

  const categories = guild.channels.cache.filter(
    (c) => c.type === ChannelType.GuildCategory
  );
  if (categories.size === 0) return null;

  return (
    categories.find((c) => normalizeText(c.name) === target) ||
    categories.find((c) => normalizeText(c.name).includes(target)) ||
    null
  );
}

function findCategoryId(guild, hint, channelName, member = null) {
  const categories = guild.channels.cache.filter(
    (c) => c.type === ChannelType.GuildCategory && canMemberViewChannel(c, member, guild)
  );

  if (categories.size === 0) return null;

  const lower = (s) => (s || '').toLowerCase();

  const matchAny = (cat, keywords) => {
    const n = lower(cat.name);
    return keywords.some((k) => n.includes(k));
  };

  if (hint === 'important') {
    const found = categories.find((c) =>
      matchAny(c, ['important', 'info', 'annonce', 'regle', 'reglement', 'welcome'])
    );
    if (found) return found.id;
  }

  if (hint === 'discussion') {
    const found = categories.find((c) =>
      matchAny(c, ['discussion', 'general', 'chat', 'communaute', 'salon'])
    );
    if (found) return found.id;
  }

  const nameLower = lower(channelName);
  const autoRules = [
    {
      keywords: ['annonce', 'info', 'regle', 'welcome', 'presentation'],
      cats: ['important', 'info', 'annonce', 'regle'],
    },
    {
      keywords: ['general', 'discussion', 'chat', 'debat'],
      cats: ['discussion', 'general', 'chat'],
    },
    { keywords: ['jeu', 'game', 'gaming'], cats: ['gaming', 'jeu'] },
    { keywords: ['music', 'musique'], cats: ['music', 'musique'] },
  ];

  for (const rule of autoRules) {
    if (rule.keywords.some((k) => nameLower.includes(k))) {
      const found = categories.find((c) => matchAny(c, rule.cats));
      if (found) return found.id;
    }
  }

  return null;
}

const APP_DIRECTORY_SEARCH_URL =
  'https://discord.com/api/v9/application-directory-static/search';

const APP_DIRECTORY_CATEGORIES = [
  { id: 6, keywords: ['jeu', 'jeux', 'game', 'games', 'gaming'] },
  { id: 4, keywords: ['divertissement', 'divertissements', 'entertainment', 'fun', 'musique', 'music'] },
  { id: 8, keywords: ['moderation', 'outil', 'outils', 'tool', 'tools', 'mod', 'admin'] },
  { id: 9, keywords: ['social', 'communaute', 'community'] },
  { id: 10, keywords: ['service', 'services', 'utilitaire', 'utilitaires', 'utility', 'utilities'] },
];

function resolveAppDirectoryCategoryId(category) {
  const raw = String(category || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const num = Number(raw);
    return APP_DIRECTORY_CATEGORIES.some((c) => c.id === num) ? num : null;
  }
  const norm = normalizeText(raw);
  const found = APP_DIRECTORY_CATEGORIES.find((c) =>
    c.keywords.some((k) => norm === k || norm.includes(k))
  );
  return found ? found.id : null;
}

function formatAppDirectoryCount(count) {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
  return String(Math.round(count)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' serveurs';
}

async function searchAppDirectory(args, { fetchFn } = {}) {
  const query = String(args?.query || '').trim();
  if (!query) {
    return {
      ok: false,
      error: 'Parametre "query" manquant pour la recherche dans l App Directory Discord.',
    };
  }

  let limit = Number.parseInt(args?.limit, 10);
  if (!Number.isFinite(limit)) limit = 5;
  limit = Math.max(1, Math.min(10, limit));

  const categoryId = resolveAppDirectoryCategoryId(args?.category);
  const params = new URLSearchParams({
    query,
    page: '1',
    locale: 'fr',
  });
  if (categoryId !== null) {
    params.set('category_id', String(categoryId));
  }

  const fetchImpl = fetchFn || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      error: 'Client HTTP indisponible pour interroger l App Directory Discord.',
    };
  }

  const url = APP_DIRECTORY_SEARCH_URL + '?' + params.toString();
  let res;
  try {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 10000) : null;
    try {
      res = await fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      });
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  } catch (err) {
    return {
      ok: false,
      error: 'Impossible de contacter l App Directory Discord : ' + err.message,
    };
  }

  if (!res || !res.ok) {
    const status = res ? res.status : 'inconnu';
    return {
      ok: false,
      error: 'Erreur App Directory Discord (HTTP ' + status + ').',
    };
  }

  let payload;
  try {
    const rawText = await readResponseTextWithLimit(res, MAX_APP_DIRECTORY_BYTES);
    payload = rawText !== null ? JSON.parse(rawText) : await res.json();
  } catch (err) {
    if (err?.code === 'RESPONSE_TOO_LARGE') {
      return {
        ok: false,
        error: 'Reponse de l App Directory Discord trop volumineuse.',
      };
    }
    return {
      ok: false,
      error: 'Reponse JSON invalide de l App Directory Discord.',
    };
  }

  const rawResults = Array.isArray(payload?.results) ? payload.results : [];
  const entries = rawResults
    .map((item) => (item && item.data ? item.data : item))
    .filter((app) => app && app.id && app.name)
    .slice(0, limit);

  if (entries.length === 0) {
    return {
      ok: true,
      result:
        'Aucun bot ou application trouve dans l App Directory Discord pour "' + query + '".',
    };
  }

  const totalCount =
    typeof payload?.result_count === 'number' && payload.result_count >= entries.length
      ? payload.result_count
      : entries.length;

  const lines = [
    'Resultats App Directory Discord pour "' +
      query +
      '" (' +
      entries.length +
      ' sur ' +
      totalCount +
      ') :',
  ];

  for (let i = 0; i < entries.length; i += 1) {
    const app = entries[i];
    const meta = [];
    if (app.is_verified) meta.push('Verifie');
    const serverLabel = formatAppDirectoryCount(app.directory_entry?.guild_count);
    if (serverLabel) meta.push(serverLabel);
    if (Array.isArray(app.categories) && app.categories.length > 0 && app.categories[0]?.name) {
      meta.push(app.categories[0].name);
    }

    const rawDesc =
      app.directory_entry?.short_description || app.description || app.summary || '';
    const cleanDesc = String(rawDesc).replace(/\s+/g, ' ').trim();
    const shortDesc =
      cleanDesc.length > 130 ? cleanDesc.slice(0, 127) + '...' : cleanDesc;

    const appUrl = 'https://discord.com/application-directory/' + app.id;
    const entryBlock =
      (i + 1) +
      '. **' +
      app.name +
      '**' +
      (meta.length ? ' (' + meta.join(' | ') + ')' : '') +
      (shortDesc ? ' — ' + shortDesc : '') +
      '\n   ' +
      appUrl;

    if (lines.join('\n').length + entryBlock.length + 1 > 1800) {
      break;
    }
    lines.push(entryBlock);
  }

  return {
    ok: true,
    result: lines.join('\n'),
  };
}

function ensureCommunityOnboardingReady(guild, { requireEdit = false } = {}) {
  if (!isCommunityGuild(guild)) {
    return {
      ok: false,
      error:
        'L Onboarding et Salons et roles necessitent le mode Communaute active sur ce serveur.',
    };
  }
  if (
    typeof guild?.fetchOnboarding !== 'function' ||
    (requireEdit && typeof guild?.editOnboarding !== 'function')
  ) {
    return {
      ok: false,
      error: 'Gestion de l Onboarding indisponible sur ce client Discord.',
    };
  }
  return { ok: true };
}

function findOnboardingChannelByInput(guild, rawChannel, allowedTypes = ONBOARDING_SUPPORTED_CHANNEL_TYPES) {
  const clean = String(rawChannel || '').trim().replace(/^#/, '');
  if (!clean || !guild?.channels?.cache) return null;

  const channelId = extractSnowflakeId(clean);
  if (channelId) {
    const byId = guild.channels.cache.get(channelId);
    return byId && allowedTypes.has(byId.type) ? byId : null;
  }

  const managed = findManagedChannelByName(guild, clean);
  if (managed && allowedTypes.has(managed.type)) return managed;

  const lower = clean.toLowerCase();
  const sanitized = sanitizeChannelName(clean);
  const normalized = normalizeText(clean);
  const candidates = Array.from(guild.channels.cache.values()).filter((c) =>
    allowedTypes.has(c.type)
  );
  return (
    candidates.find((c) => c.name.toLowerCase() === lower) ||
    (sanitized && candidates.find((c) => c.name.toLowerCase() === sanitized)) ||
    candidates.find((c) => normalizeText(c.name) === normalized) ||
    (sanitized && candidates.find((c) => sanitizeChannelName(c.name) === sanitized)) ||
    null
  );
}

function parseRefArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.includes(',')) {
      return trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return [trimmed];
  }
  return [];
}

function resolveOnboardingChannelList(
  guild,
  rawList,
  member,
  allowedTypes = ONBOARDING_SUPPORTED_CHANNEL_TYPES
) {
  const items = parseRefArray(rawList);
  const channels = [];
  const seen = new Set();

  for (const item of items) {
    const ch = findOnboardingChannelByInput(guild, item, allowedTypes);
    if (!ch || !canMemberViewChannel(ch, member, guild)) {
      return {
        ok: false,
        error: 'Salon introuvable ou type non supporte : ' + String(item),
      };
    }
    if (!seen.has(ch.id)) {
      seen.add(ch.id);
      channels.push(ch);
    }
  }

  return { ok: true, channels };
}

function resolveOnboardingRoleList(guild, rawList) {
  const items = parseRefArray(rawList);
  const roles = [];
  const seen = new Set();

  for (const item of items) {
    const rawStr = String(item || '').trim();
    const norm = normalizeText(rawStr);
    const id = extractSnowflakeId(rawStr);
    if (norm === '@everyone' || norm === 'everyone' || (id && guild?.id && id === guild.id)) {
      return {
        ok: false,
        securityAlert: true,
        error: '🛡️ Securite : impossible d attribuer le role @everyone via l Onboarding.',
      };
    }
    const role = findRoleByName(guild, rawStr);
    if (!role) {
      return { ok: false, error: 'Role introuvable : ' + rawStr };
    }
    if (!seen.has(role.id)) {
      seen.add(role.id);
      roles.push(role);
    }
  }

  return { ok: true, roles };
}

function canMemberViewDisabledOnboarding(guild, member) {
  if (!member) return true;
  if (isGuildOwner(guild, member)) return true;
  return Boolean(
    member.permissions?.has?.(PermissionsBitField.Flags.Administrator) ||
      member.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)
  );
}

async function getOnboardingTool(guild, member) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: false });
  if (!ready.ok) {
    return { ok: false, error: ready.error };
  }

  const onboarding = await guild.fetchOnboarding();
  const snap = serializeOnboardingSnapshot(onboarding);

  if (!snap.enabled && !canMemberViewDisabledOnboarding(guild, member)) {
    return {
      ok: false,
      error:
        'L Onboarding est actuellement desactive sur ce serveur (permission Gerer le serveur requise pour consulter sa configuration).',
    };
  }

  const referencedVisibleChannels = [];
  for (const chId of snap.defaultChannels || []) {
    const ch = guild.channels?.cache?.get?.(chId);
    if (ch && canMemberViewChannel(ch, member, guild)) {
      referencedVisibleChannels.push(ch);
    }
  }
  for (const p of snap.prompts || []) {
    for (const o of p.options || []) {
      for (const chId of o.channels || []) {
        const ch = guild.channels?.cache?.get?.(chId);
        if (ch && canMemberViewChannel(ch, member, guild)) {
          referencedVisibleChannels.push(ch);
        }
      }
    }
  }
  const containsPrivateData =
    !snap.enabled || referencedVisibleChannels.some((c) => !isChannelPubliclyVisible(c, guild));

  return {
    ok: true,
    containsPrivateData,
    result: formatOnboardingSummary(guild, snap, {
      member,
      canMemberViewChannel,
      includeAudit: true,
    }),
  };
}

async function getWelcomeScreenTool(guild, member) {
  if (!isCommunityGuild(guild)) {
    return {
      ok: false,
      error: 'L Ecran de bienvenue necessite le mode Communaute active sur ce serveur.',
    };
  }
  if (typeof guild?.fetchWelcomeScreen !== 'function') {
    return {
      ok: false,
      error: 'Lecture de l Ecran de bienvenue indisponible sur ce client Discord.',
    };
  }

  let ws;
  try {
    ws = await guild.fetchWelcomeScreen();
  } catch (err) {
    return {
      ok: false,
      error: 'Aucun Ecran de bienvenue configure ou accessible (' + err.message + ').',
    };
  }

  const snap = serializeWelcomeScreenSnapshot(ws, guild);
  if (!snap.enabled && !canMemberViewDisabledOnboarding(guild, member)) {
    return {
      ok: false,
      error:
        'L Ecran de bienvenue est actuellement desactive (permission Gerer le serveur requise pour le consulter).',
    };
  }

  let onboardingEnabled = false;
  if (typeof guild.fetchOnboarding === 'function') {
    try {
      const ob = await guild.fetchOnboarding();
      onboardingEnabled = Boolean(ob?.enabled);
    } catch {
      // Ignore optional onboarding status lookup
    }
  }

  const referencedVisibleChannels = [];
  for (const wc of snap.welcomeChannels || []) {
    const chId = wc?.channel || wc?.channelId;
    const ch = chId ? guild.channels?.cache?.get?.(chId) : null;
    if (ch && canMemberViewChannel(ch, member, guild)) {
      referencedVisibleChannels.push(ch);
    }
  }
  const containsPrivateData =
    !snap.enabled || referencedVisibleChannels.some((c) => !isChannelPubliclyVisible(c, guild));

  return {
    ok: true,
    containsPrivateData,
    result: formatWelcomeScreenSummary(guild, snap, {
      member,
      canMemberViewChannel,
      onboardingEnabled,
    }),
  };
}

async function manageOnboardingDefaultChannels(args, guild, member, { mode, userText }) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: true });
  if (!ready.ok) return ready;

  const rawAction = normalizeText(args.action || '');
  let action;
  if (['add', 'ajouter', 'ajout'].includes(rawAction)) action = 'add';
  else if (['remove', 'retirer', 'supprimer', 'enlever'].includes(rawAction)) action = 'remove';
  else if (['set', 'definir', 'remplacer'].includes(rawAction)) action = 'set';
  else {
    return {
      ok: false,
      error: 'Parametre "action" invalide. Utilise "add", "remove" ou "set".',
    };
  }

  const chanRes = resolveOnboardingChannelList(guild, args.channels, member);
  if (!chanRes.ok) return chanRes;
  if (chanRes.channels.length === 0) {
    return { ok: false, error: 'Il manque au moins un salon cible dans "channels".' };
  }

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  const targetIds = chanRes.channels.map((c) => c.id);
  const chanLabels = chanRes.channels.map((c) => '#' + c.name).join(', ');
  const actionLabel =
    action === 'add' ? 'Ajouter' : action === 'remove' ? 'Retirer' : 'Definir';

  const auth = authorizeAction({
    toolName: 'manage_onboarding_default_channels',
    args: { ...args, action, channels: targetIds },
    userText,
    mode,
    guild,
    member,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
    title: actionLabel + ' les salons par defaut de l Onboarding',
    summaryLines: ['Action : ' + actionLabel, 'Salons : ' + chanLabels],
  });
  if (!auth.ok) return auth;

  const current = await guild.fetchOnboarding();
  const prev = serializeOnboardingSnapshot(current);

  let nextDefaultChannels;
  if (action === 'add') {
    nextDefaultChannels = [...new Set([...prev.defaultChannels, ...targetIds])];
  } else if (action === 'remove') {
    const toRemove = new Set(targetIds);
    nextDefaultChannels = prev.defaultChannels.filter((id) => !toRemove.has(id));
  } else {
    nextDefaultChannels = [...targetIds];
  }

  const candidateState = { ...prev, defaultChannels: nextDefaultChannels };
  const diag = diagnoseOnboardingCompliance(guild, candidateState);
  if (prev.enabled && !diag.ok) {
    return {
      ok: false,
      error:
        'Modification refusee car l Onboarding est actif et ne respecterait plus les exigences Discord : ' +
        diag.issues.join(' '),
    };
  }

  await guild.editOnboarding({
    ...candidateState,
    reason: 'Modification salons par defaut Onboarding via CIVIS',
  });

  const complianceNote =
    !prev.enabled && !diag.ok
      ? '\nNote : ' + diag.issues.join(' ')
      : '';

  return {
    ok: true,
    undo: {
      kind: 'restore_onboarding',
      prevState: prev,
      label: 'Restaurer les salons par defaut de l Onboarding',
    },
    result:
      'Salons par defaut de l Onboarding mis a jour (' +
      actionLabel.toLowerCase() +
      ' : ' +
      chanLabels +
      '). Total actuel : ' +
      nextDefaultChannels.length +
      ' salon(s).' +
      complianceNote,
  };
}

function buildResolvedOnboardingOption(
  guild,
  rawOpt,
  member,
  { isUpdate = false, existingOpt = null } = {}
) {
  if (!rawOpt || typeof rawOpt !== 'object') {
    return { ok: false, error: 'Option Onboarding invalide (objet attendu).' };
  }

  let emoji = existingOpt ? existingOpt.emoji : null;
  if (rawOpt.emoji !== undefined) {
    const emojiRes = resolveGuildEmojiInput(guild, rawOpt.emoji, { forWelcomeScreen: false });
    if (!emojiRes.ok) return emojiRes;
    emoji = emojiRes.emoji;
  }

  let title;
  if (rawOpt.title !== undefined) {
    const rawTitle = String(rawOpt.title || '').trim();
    const { title: cleanedTitle, extractedEmoji } = stripLeadingEmojiFromTitle(rawTitle);
    title = cleanedTitle;
    if (!emoji && extractedEmoji) {
      const extractedRes = resolveGuildEmojiInput(guild, extractedEmoji, {
        forWelcomeScreen: false,
      });
      if (extractedRes.ok && extractedRes.emoji) {
        emoji = extractedRes.emoji;
      }
    }
    if (!title) {
      return { ok: false, error: 'Le titre d une option Onboarding ne peut pas etre vide.' };
    }
    if (title.length > MAX_OPTION_TITLE_LEN) {
      return {
        ok: false,
        error:
          'Le titre de l option "' +
          title.slice(0, 30) +
          '..." depasse ' +
          MAX_OPTION_TITLE_LEN +
          ' caracteres (' +
          title.length +
          ').',
      };
    }
  } else if (isUpdate && existingOpt) {
    title = existingOpt.title;
  } else {
    return { ok: false, error: 'Il manque le titre ("title") d une option Onboarding.' };
  }

  let description = existingOpt ? existingOpt.description : null;
  if (rawOpt.description !== undefined) {
    if (rawOpt.description === null || String(rawOpt.description).trim() === '') {
      description = null;
    } else {
      description = String(rawOpt.description).trim();
      if (description.length > MAX_OPTION_DESC_LEN) {
        return {
          ok: false,
          error:
            'La description de l option "' +
            title +
            '" depasse ' +
            MAX_OPTION_DESC_LEN +
            ' caracteres (' +
            description.length +
            ').',
        };
      }
    }
  }

  let roles = [];
  let roleIds = existingOpt ? [...(existingOpt.roles || [])] : [];
  if (rawOpt.roles !== undefined) {
    const roleRes = resolveOnboardingRoleList(guild, rawOpt.roles);
    if (!roleRes.ok) return roleRes;
    roles = roleRes.roles;
    roleIds = roleRes.roles.map((r) => r.id);
  } else if (roleIds.length > 0) {
    roles = roleIds.map((id) => guild?.roles?.cache?.get?.(id)).filter(Boolean);
  }

  let channelIds = existingOpt ? [...(existingOpt.channels || [])] : [];
  if (rawOpt.channels !== undefined) {
    const chanRes = resolveOnboardingChannelList(guild, rawOpt.channels, member);
    if (!chanRes.ok) return chanRes;
    channelIds = chanRes.channels.map((c) => c.id);
  }

  if (roleIds.length === 0 && channelIds.length === 0) {
    return {
      ok: false,
      error:
        'L option "' +
        title +
        '" doit attribuer au moins un role ou un salon.',
    };
  }

  return {
    ok: true,
    roleObjects: roles,
    option: {
      ...(existingOpt?.id ? { id: existingOpt.id } : rawOpt.id ? { id: String(rawOpt.id) } : {}),
      title,
      description,
      emoji,
      roles: roleIds,
      channels: channelIds,
    },
  };
}

async function upsertOnboardingPrompt(args, guild, member, { mode, userText }) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: true });
  if (!ready.ok) return ready;

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  const current = await guild.fetchOnboarding();
  const prev = serializeOnboardingSnapshot(current);

  const rawPromptQuery = args.prompt !== undefined ? String(args.prompt || '').trim() : '';
  let existingPrompt = null;
  if (rawPromptQuery) {
    const match = findPromptInSnapshot(prev, rawPromptQuery);
    if (match.ambiguous) {
      return {
        ok: false,
        error:
          'Plusieurs questions correspondent a "' +
          rawPromptQuery +
          '". Utilise son ID exact.',
      };
    }
    if (!match.found) {
      return { ok: false, error: 'Question Onboarding introuvable : "' + rawPromptQuery + '".' };
    }
    existingPrompt = match.found;
  } else if (args.title) {
    const titleNorm = normalizeText(args.title);
    const byExactTitle = prev.prompts.filter((p) => normalizeText(p.title) === titleNorm);
    if (byExactTitle.length === 1) {
      existingPrompt = byExactTitle[0];
    }
  }

  const isUpdate = Boolean(existingPrompt);
  let title;
  if (args.title !== undefined && String(args.title).trim() !== '') {
    title = String(args.title).trim();
  } else if (existingPrompt) {
    title = existingPrompt.title;
  } else {
    return { ok: false, error: 'Il manque le titre ("title") de la question Onboarding.' };
  }

  if (title.length > MAX_PROMPT_TITLE_LEN) {
    return {
      ok: false,
      error:
        'Le titre de la question depasse ' +
        MAX_PROMPT_TITLE_LEN +
        ' caracteres (' +
        title.length +
        ').',
    };
  }

  let promptType = existingPrompt ? existingPrompt.type : resolvePromptType(undefined).type;
  if (args.type !== undefined && String(args.type).trim() !== '') {
    const typeRes = resolvePromptType(args.type);
    if (!typeRes.ok) return typeRes;
    promptType = typeRes.type;
  }

  const parsedSingleSelect = parseOptionalBoolean(args.single_select);
  const singleSelect =
    parsedSingleSelect !== undefined
      ? parsedSingleSelect
      : existingPrompt
        ? existingPrompt.singleSelect
        : false;

  const parsedRequired = parseOptionalBoolean(args.required);
  const required =
    parsedRequired !== undefined
      ? parsedRequired
      : existingPrompt
        ? existingPrompt.required
        : false;

  const parsedInOnboarding = parseOptionalBoolean(args.in_onboarding);
  const inOnboarding =
    parsedInOnboarding !== undefined
      ? parsedInOnboarding
      : existingPrompt
        ? existingPrompt.inOnboarding
        : true;

  let resolvedOptions = [];
  const allRoleObjectsMap = new Map();

  if (args.options !== undefined) {
    if (!Array.isArray(args.options) || args.options.length === 0) {
      return {
        ok: false,
        error: 'Une question Onboarding doit contenir au moins une option dans "options".',
      };
    }
    for (const rawOpt of args.options) {
      let existingOpt = null;
      if (existingPrompt) {
        if (rawOpt?.id) {
          existingOpt = existingPrompt.options.find((o) => o.id === String(rawOpt.id)) || null;
        }
        if (!existingOpt && rawOpt?.title) {
          const optNorm = normalizeText(rawOpt.title);
          existingOpt =
            existingPrompt.options.find((o) => normalizeText(o.title) === optNorm) || null;
        }
      }
      const optRes = buildResolvedOnboardingOption(guild, rawOpt, member, {
        isUpdate: Boolean(existingOpt),
        existingOpt,
      });
      if (!optRes.ok) return optRes;
      resolvedOptions.push(optRes.option);
      for (const r of optRes.roleObjects) {
        allRoleObjectsMap.set(r.id, r);
      }
    }
  } else if (existingPrompt) {
    resolvedOptions = existingPrompt.options.map((o) => ({ ...o }));
    for (const o of resolvedOptions) {
      for (const rId of o.roles || []) {
        const r = guild?.roles?.cache?.get?.(rId);
        if (r) allRoleObjectsMap.set(r.id, r);
      }
    }
  } else {
    return {
      ok: false,
      error: 'Il manque le tableau "options" pour creer la question Onboarding.',
    };
  }

  const allRoleObjects = [...allRoleObjectsMap.values()];
  const roleSecCheck = validateSelfAssignableRoles(guild, allRoleObjects, member);
  if (!roleSecCheck.ok) {
    return {
      ok: false,
      securityAlert: Boolean(roleSecCheck.securityAlert),
      error: roleSecCheck.error,
    };
  }

  const summaryLines = [
    'Question : "' + title + '"',
    'Emplacement : ' + (inOnboarding ? 'Accueil + Salons et roles' : 'Salons et roles uniquement'),
    'Type : ' +
      getPromptTypeLabel(promptType) +
      (singleSelect ? ' (choix unique)' : ' (choix multiples)') +
      (required ? ', obligatoire' : ''),
    'Options (' + resolvedOptions.length + ') : ' + resolvedOptions.map((o) => o.title).join(', '),
  ];

  const auth = authorizeAction({
    toolName: 'upsert_onboarding_prompt',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
    targetRoles: allRoleObjects,
    title: (isUpdate ? 'Modifier' : 'Creer') + ' la question Onboarding "' + title + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const nextPrompt = {
    ...(existingPrompt?.id ? { id: existingPrompt.id } : {}),
    title,
    type: promptType,
    singleSelect,
    required,
    inOnboarding,
    options: resolvedOptions,
  };

  const nextPrompts = existingPrompt
    ? prev.prompts.map((p) => (p === existingPrompt ? nextPrompt : p))
    : [...prev.prompts, nextPrompt];

  await guild.editOnboarding({
    ...prev,
    prompts: nextPrompts,
    reason: (isUpdate ? 'Modification' : 'Creation') + ' question Onboarding via CIVIS',
  });

  const warnNote =
    roleSecCheck.warnings.length > 0 ? '\n⚠️ ' + roleSecCheck.warnings.join(' ') : '';

  return {
    ok: true,
    undo: {
      kind: 'restore_onboarding',
      prevState: prev,
      label: isUpdate
        ? 'Restaurer la question "' + existingPrompt.title + '"'
        : 'Supprimer la question creee "' + title + '"',
    },
    result:
      'Question Onboarding "' +
      title +
      '" ' +
      (isUpdate ? 'modifiee' : 'creee') +
      ' avec succes (' +
      resolvedOptions.length +
      ' option(s), ' +
      (inOnboarding ? 'Accueil + Salons et roles' : 'Salons et roles uniquement') +
      ').' +
      warnNote,
  };
}

async function manageOnboardingOption(args, guild, member, { mode, userText }) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: true });
  if (!ready.ok) return ready;

  const rawPrompt = String(args.prompt || '').trim();
  if (!rawPrompt) {
    return { ok: false, error: 'Il manque la question cible ("prompt").' };
  }

  const rawAction = normalizeText(args.action || '');
  let action;
  if (['add', 'ajouter', 'ajout'].includes(rawAction)) action = 'add';
  else if (['update', 'modify', 'modifier', 'maj'].includes(rawAction)) action = 'update';
  else if (['remove', 'delete', 'retirer', 'supprimer', 'enlever'].includes(rawAction)) action = 'remove';
  else {
    return {
      ok: false,
      error: 'Parametre "action" invalide. Utilise "add", "update" ou "remove".',
    };
  }

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  const current = await guild.fetchOnboarding();
  const prev = serializeOnboardingSnapshot(current);

  const promptMatch = findPromptInSnapshot(prev, rawPrompt);
  if (promptMatch.ambiguous) {
    return {
      ok: false,
      error: 'Plusieurs questions correspondent a "' + rawPrompt + '". Utilise l ID exact.',
    };
  }
  if (!promptMatch.found) {
    return { ok: false, error: 'Question Onboarding introuvable : "' + rawPrompt + '".' };
  }

  const targetPrompt = promptMatch.found;
  let nextOptions;
  let optionTitleForMsg = '';
  let targetRoles = [];
  let roleWarnings = [];

  if (action === 'remove') {
    const rawOptQuery = String(args.option || args.title || '').trim();
    if (!rawOptQuery) {
      return { ok: false, error: 'Il manque l option a retirer ("option").' };
    }
    const optMatch = findOptionInPrompt(targetPrompt, rawOptQuery);
    if (optMatch.ambiguous) {
      return {
        ok: false,
        error: 'Plusieurs options correspondent a "' + rawOptQuery + '". Utilise l ID exact.',
      };
    }
    if (!optMatch.found) {
      return {
        ok: false,
        error:
          'Option "' +
          rawOptQuery +
          '" introuvable dans la question "' +
          targetPrompt.title +
          '".',
      };
    }
    if (targetPrompt.options.length <= 1) {
      return {
        ok: false,
        error:
          'Impossible de retirer la derniere option de "' +
          targetPrompt.title +
          '". Utilise delete_onboarding_prompt pour supprimer toute la question.',
      };
    }
    optionTitleForMsg = optMatch.found.title;
    nextOptions = targetPrompt.options.filter((o) => o !== optMatch.found);
  } else if (action === 'add') {
    const optRes = buildResolvedOnboardingOption(guild, args, member, { isUpdate: false });
    if (!optRes.ok) return optRes;
    const secCheck = validateSelfAssignableRoles(guild, optRes.roleObjects, member);
    if (!secCheck.ok) {
      return {
        ok: false,
        securityAlert: Boolean(secCheck.securityAlert),
        error: secCheck.error,
      };
    }
    targetRoles = optRes.roleObjects;
    roleWarnings = secCheck.warnings;
    optionTitleForMsg = optRes.option.title;
    nextOptions = [...targetPrompt.options, optRes.option];
  } else {
    const rawOptQuery = String(args.option || args.title || '').trim();
    if (!rawOptQuery) {
      return { ok: false, error: 'Il manque l option a modifier ("option").' };
    }
    const optMatch = findOptionInPrompt(targetPrompt, rawOptQuery);
    if (optMatch.ambiguous) {
      return {
        ok: false,
        error: 'Plusieurs options correspondent a "' + rawOptQuery + '". Utilise l ID exact.',
      };
    }
    if (!optMatch.found) {
      return {
        ok: false,
        error:
          'Option "' +
          rawOptQuery +
          '" introuvable dans la question "' +
          targetPrompt.title +
          '".',
      };
    }
    const hasChanges =
      args.title !== undefined ||
      args.description !== undefined ||
      args.emoji !== undefined ||
      args.roles !== undefined ||
      args.channels !== undefined;
    if (!hasChanges) {
      return { ok: false, error: 'Aucune modification demandee pour cette option.' };
    }
    const optRes = buildResolvedOnboardingOption(guild, args, member, {
      isUpdate: true,
      existingOpt: optMatch.found,
    });
    if (!optRes.ok) return optRes;
    const secCheck = validateSelfAssignableRoles(guild, optRes.roleObjects, member);
    if (!secCheck.ok) {
      return {
        ok: false,
        securityAlert: Boolean(secCheck.securityAlert),
        error: secCheck.error,
      };
    }
    targetRoles = optRes.roleObjects;
    roleWarnings = secCheck.warnings;
    optionTitleForMsg = optRes.option.title;
    nextOptions = targetPrompt.options.map((o) => (o === optMatch.found ? optRes.option : o));
  }

  const actionVerb =
    action === 'add' ? 'Ajouter' : action === 'update' ? 'Modifier' : 'Retirer';

  const auth = authorizeAction({
    toolName: 'manage_onboarding_option',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
    targetRoles,
    title: actionVerb + ' l option "' + optionTitleForMsg + '" dans "' + targetPrompt.title + '"',
    summaryLines: [
      'Question : "' + targetPrompt.title + '"',
      'Action : ' + actionVerb + ' l option "' + optionTitleForMsg + '"',
    ],
  });
  if (!auth.ok) return auth;

  const nextPrompts = prev.prompts.map((p) =>
    p === targetPrompt ? { ...p, options: nextOptions } : p
  );

  await guild.editOnboarding({
    ...prev,
    prompts: nextPrompts,
    reason: actionVerb + ' option Onboarding via CIVIS',
  });

  const warnNote = roleWarnings.length > 0 ? '\n⚠️ ' + roleWarnings.join(' ') : '';

  return {
    ok: true,
    undo: {
      kind: 'restore_onboarding',
      prevState: prev,
      label: 'Restaurer les options de "' + targetPrompt.title + '"',
    },
    result:
      'Option "' +
      optionTitleForMsg +
      '" ' +
      (action === 'add' ? 'ajoutee' : action === 'update' ? 'modifiee' : 'retiree') +
      ' dans la question "' +
      targetPrompt.title +
      '".' +
      warnNote,
  };
}

async function deleteOnboardingPrompt(args, guild, member, { mode, userText, confirmed = false }) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: true });
  if (!ready.ok) return ready;

  const rawPrompt = String(args.prompt || '').trim();
  if (!rawPrompt) {
    return { ok: false, error: 'Il manque la question Onboarding a supprimer ("prompt").' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  });
  if (!botCheck.ok) return { ok: false, error: botCheck.error };

  const current = await guild.fetchOnboarding();
  const prev = serializeOnboardingSnapshot(current);

  const promptMatch = findPromptInSnapshot(prev, rawPrompt);
  if (promptMatch.ambiguous) {
    return {
      ok: false,
      error: 'Plusieurs questions correspondent a "' + rawPrompt + '". Utilise l ID exact.',
    };
  }
  if (!promptMatch.found) {
    return { ok: false, error: 'Question Onboarding introuvable : "' + rawPrompt + '".' };
  }

  const targetPrompt = promptMatch.found;
  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  });

  const summaryLines = [
    'Question : "' + targetPrompt.title + '"',
    'Options : ' + targetPrompt.options.length + ' (' + targetPrompt.options.map((o) => o.title).join(', ') + ')',
    'Emplacement : ' +
      (targetPrompt.inOnboarding ? 'Accueil + Salons et roles' : 'Salons et roles uniquement'),
  ];

  if (!memberCheck.authorized) {
    if (confirmed) {
      return { ok: false, error: memberCheck.reason };
    }
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'permission_delete',
        toolName: 'delete_onboarding_prompt',
        args: { ...args, prompt: targetPrompt.id || targetPrompt.title },
        userText,
        mode,
        title: 'Supprimer la question Onboarding "' + targetPrompt.title + '"',
        summaryLines: [
          ...summaryLines,
          'Sans validation par un membre autorise, la demande expirera sans modifier l Onboarding.',
        ],
        requiredPermission: 'ManageGuild',
        requiredPermissions: ['ManageGuild', 'ManageRoles'],
        requiredPermissionLabel: ['ManageGuild', 'ManageRoles'].map(getPermissionLabel).join(', '),
        targetChannelId: null,
        targetRoleId: null,
        targetRoleIds: [],
        requestedPermFlags: [],
        reason: memberCheck.reason,
        onTimeoutAction: 'ignore',
      },
    };
  }

  if (!confirmed) {
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'confirm_delete',
        toolName: 'delete_onboarding_prompt',
        args: { ...args, prompt: targetPrompt.id || targetPrompt.title },
        userText,
        mode,
        title: 'Supprimer la question Onboarding "' + targetPrompt.title + '"',
        summaryLines: [
          ...summaryLines,
          'Sans confirmation dans 30s, la question ne sera pas supprimee.',
        ],
        requiredPermission: 'ManageGuild',
        requiredPermissions: ['ManageGuild', 'ManageRoles'],
        requiredPermissionLabel: ['ManageGuild', 'ManageRoles'].map(getPermissionLabel).join(', '),
        targetChannelId: null,
        targetRoleId: null,
        targetRoleIds: [],
        requestedPermFlags: [],
        reason: 'Confirmation obligatoire avant suppression de la question Onboarding.',
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS,
        onTimeoutAction: 'ignore',
      },
    };
  }

  const nextPrompts = prev.prompts.filter((p) => p !== targetPrompt);
  await guild.editOnboarding({
    ...prev,
    prompts: nextPrompts,
    reason: 'Suppression question Onboarding via CIVIS',
  });

  return {
    ok: true,
    undo: {
      kind: 'restore_onboarding',
      prevState: prev,
      label: 'Restaurer la question supprimee "' + targetPrompt.title + '"',
    },
    result: 'Question Onboarding "' + targetPrompt.title + '" supprimee avec succes.',
  };
}

async function configureOnboarding(args, guild, member, { mode, userText }) {
  const ready = ensureCommunityOnboardingReady(guild, { requireEdit: true });
  if (!ready.ok) return ready;

  const enabled = parseOptionalBoolean(args.enabled);
  const hasModeArg = args.mode !== undefined && String(args.mode).trim() !== '';
  let modeRes = null;
  if (hasModeArg) {
    modeRes = resolveOnboardingMode(args.mode);
    if (!modeRes.ok) return modeRes;
  }

  if (enabled === undefined && !modeRes) {
    return {
      ok: false,
      error: 'Aucune modification demandee : precise "enabled" (true/false) et/ou "mode" (default/advanced).',
    };
  }

  const summaryLines = [];
  if (enabled !== undefined) summaryLines.push('Statut : ' + (enabled ? 'Activer' : 'Desactiver'));
  if (modeRes) summaryLines.push('Mode : ' + modeRes.label);

  const auth = authorizeAction({
    toolName: 'configure_onboarding',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
    title: 'Configurer l Onboarding du serveur',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const current = await guild.fetchOnboarding();
  const prev = serializeOnboardingSnapshot(current);

  const nextState = {
    ...prev,
    enabled: enabled !== undefined ? enabled : prev.enabled,
    mode: modeRes ? modeRes.mode : prev.mode,
  };

  if (nextState.enabled) {
    const diag = diagnoseOnboardingCompliance(guild, nextState);
    if (!diag.ok) {
      return {
        ok: false,
        error: 'Impossible d activer l Onboarding : ' + diag.issues.join(' '),
      };
    }
  }

  await guild.editOnboarding({
    ...nextState,
    reason: 'Configuration Onboarding via CIVIS',
  });

  return {
    ok: true,
    undo: {
      kind: 'restore_onboarding',
      prevState: prev,
      label: 'Restaurer la configuration Onboarding',
    },
    result:
      'Configuration Onboarding mise a jour.\n' +
      'Statut : ' +
      (nextState.enabled ? 'Active' : 'Desactive') +
      '\nMode : ' +
      getOnboardingModeLabel(nextState.mode),
  };
}

async function configureWelcomeScreen(args, guild, member, { mode, userText }) {
  if (!isCommunityGuild(guild)) {
    return {
      ok: false,
      error: 'L Ecran de bienvenue necessite le mode Communaute active sur ce serveur.',
    };
  }
  if (typeof guild?.editWelcomeScreen !== 'function') {
    return {
      ok: false,
      error: 'Modification de l Ecran de bienvenue indisponible sur ce client Discord.',
    };
  }

  const enabled = parseOptionalBoolean(args.enabled);
  const hasDesc = args.description !== undefined;
  let nextDescArg;
  if (hasDesc) {
    if (args.description === null || String(args.description).trim() === '') {
      nextDescArg = null;
    } else {
      nextDescArg = String(args.description).trim();
      if (nextDescArg.length > MAX_WELCOME_DESC_LEN) {
        return {
          ok: false,
          error:
            'La description de l Ecran de bienvenue depasse ' +
            MAX_WELCOME_DESC_LEN +
            ' caracteres (' +
            nextDescArg.length +
            ').',
        };
      }
    }
  }

  const hasChannels = args.channels !== undefined;
  let channelsAction = 'set';
  if (args.channels_action !== undefined && String(args.channels_action).trim() !== '') {
    const normAct = normalizeText(args.channels_action);
    if (['set', 'definir', 'remplacer'].includes(normAct)) channelsAction = 'set';
    else if (['add', 'ajouter', 'maj', 'update'].includes(normAct)) channelsAction = 'add';
    else if (['remove', 'retirer', 'supprimer', 'enlever'].includes(normAct)) channelsAction = 'remove';
    else {
      return {
        ok: false,
        error: 'Parametre "channels_action" invalide. Utilise "set", "add" ou "remove".',
      };
    }
  }

  if (enabled === undefined && !hasDesc && !hasChannels) {
    return {
      ok: false,
      error: 'Aucune modification demandee pour l Ecran de bienvenue.',
    };
  }

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  let prev = { enabled: false, description: null, welcomeChannels: [] };
  if (typeof guild.fetchWelcomeScreen === 'function') {
    try {
      const ws = await guild.fetchWelcomeScreen();
      prev = serializeWelcomeScreenSnapshot(ws, guild);
    } catch {
      // Welcome screen not yet initialized: start from empty snapshot
    }
  }

  let nextWelcomeChannels = prev.welcomeChannels.map((wc) => ({ ...wc }));

  if (hasChannels) {
    if (!Array.isArray(args.channels)) {
      return {
        ok: false,
        error: 'Le parametre "channels" doit etre un tableau.',
      };
    }

    if (channelsAction === 'remove') {
      const removeIds = new Set();
      for (const item of args.channels) {
        const ref = typeof item === 'object' ? item?.channel || item?.id || item?.name : item;
        const ch = findOnboardingChannelByInput(guild, ref, WELCOME_SUPPORTED_CHANNEL_TYPES);
        const directId = extractSnowflakeId(ref);
        if (ch) {
          if (!canMemberViewChannel(ch, member, guild)) {
            return { ok: false, error: 'Salon introuvable : ' + String(ref) };
          }
          removeIds.add(ch.id);
        } else if (directId) {
          removeIds.add(directId);
        } else {
          return { ok: false, error: 'Salon introuvable : ' + String(ref) };
        }
      }
      nextWelcomeChannels = nextWelcomeChannels.filter((wc) => !removeIds.has(wc.channel));
    } else {
      const parsedItems = [];
      for (const item of args.channels) {
        if (!item || typeof item !== 'object') {
          return {
            ok: false,
            error:
              'Chaque entree de "channels" doit etre un objet {channel, description, emoji?}.',
          };
        }
        const ch = findOnboardingChannelByInput(
          guild,
          item.channel,
          WELCOME_SUPPORTED_CHANNEL_TYPES
        );
        if (!ch || !canMemberViewChannel(ch, member, guild)) {
          return {
            ok: false,
            error:
              'Salon introuvable ou type non supporte pour l Ecran de bienvenue : ' +
              String(item.channel || '?'),
          };
        }
        const desc = String(item.description || '').trim();
        if (!desc) {
          return {
            ok: false,
            error:
              'Il manque la description pour le salon #' +
              ch.name +
              ' dans l Ecran de bienvenue.',
          };
        }
        if (desc.length > MAX_WELCOME_CHANNEL_DESC_LEN) {
          return {
            ok: false,
            error:
              'La description de #' +
              ch.name +
              ' depasse ' +
              MAX_WELCOME_CHANNEL_DESC_LEN +
              ' caracteres (' +
              desc.length +
              ').',
          };
        }
        let resolvedEmoji;
        if (item.emoji !== undefined && item.emoji !== null && String(item.emoji).trim() !== '') {
          const emojiRes = resolveGuildEmojiInput(guild, item.emoji, { forWelcomeScreen: true });
          if (!emojiRes.ok) return emojiRes;
          resolvedEmoji = emojiRes.emoji;
        }
        parsedItems.push({
          channel: ch.id,
          description: desc,
          ...(resolvedEmoji !== undefined ? { emoji: resolvedEmoji } : {}),
        });
      }

      if (channelsAction === 'set') {
        const dedup = new Map();
        for (const entry of parsedItems) dedup.set(entry.channel, entry);
        nextWelcomeChannels = [...dedup.values()];
      } else {
        const merged = new Map(nextWelcomeChannels.map((wc) => [wc.channel, wc]));
        for (const entry of parsedItems) merged.set(entry.channel, entry);
        nextWelcomeChannels = [...merged.values()];
      }
    }

    if (nextWelcomeChannels.length > MAX_WELCOME_CHANNELS) {
      return {
        ok: false,
        error:
          'L Ecran de bienvenue est limite a ' +
          MAX_WELCOME_CHANNELS +
          ' salons maximum (actuellement ' +
          nextWelcomeChannels.length +
          ').',
      };
    }
  }

  const nextEnabled = enabled !== undefined ? enabled : prev.enabled;
  const nextDescription = hasDesc ? nextDescArg : prev.description;

  const summaryLines = [];
  if (enabled !== undefined) summaryLines.push('Statut : ' + (nextEnabled ? 'Activer' : 'Desactiver'));
  if (hasDesc) summaryLines.push('Description : ' + (nextDescription || '(vide)'));
  if (hasChannels) {
    summaryLines.push(
      'Salons (' +
        channelsAction +
        ', ' +
        nextWelcomeChannels.length +
        '/' +
        MAX_WELCOME_CHANNELS +
        ') : ' +
        (nextWelcomeChannels.length
          ? nextWelcomeChannels
              .map((wc) => {
                const c = guild.channels.cache.get(wc.channel);
                return c ? '#' + c.name : wc.channel;
              })
              .join(', ')
          : '(aucun)')
    );
  }

  const auth = authorizeAction({
    toolName: 'configure_welcome_screen',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageGuild',
    title: 'Configurer l Ecran de bienvenue',
    summaryLines,
  });
  if (!auth.ok) return auth;

  await guild.editWelcomeScreen({
    enabled: nextEnabled,
    description: nextDescription,
    welcomeChannels: nextWelcomeChannels,
  });

  let onboardingNote = '';
  if (typeof guild.fetchOnboarding === 'function') {
    try {
      const ob = await guild.fetchOnboarding();
      if (ob?.enabled && nextEnabled) {
        onboardingNote =
          '\nℹ️ Note : l Onboarding complet etant actif sur ce serveur, Discord affiche l Onboarding a la place de l Ecran de bienvenue.';
      }
    } catch {
      // Ignore optional check
    }
  }

  return {
    ok: true,
    undo: {
      kind: 'restore_welcome_screen',
      prevState: prev,
      label: 'Restaurer l Ecran de bienvenue',
    },
    result:
      'Ecran de bienvenue mis a jour (' +
      (nextEnabled ? 'active' : 'desactive') +
      ', ' +
      nextWelcomeChannels.length +
      '/' +
      MAX_WELCOME_CHANNELS +
      ' salon(s)).' +
      onboardingNote,
  };
}

function resolveAutoModChannelInput(guild, rawRef, member, allowedTypes, label = 'salon') {
  const clean = String(rawRef || '').trim().replace(/^#/, '');
  if (!clean || !guild?.channels?.cache) {
    return { ok: false, error: `Il manque le ${label}.` };
  }

  const chId = extractSnowflakeId(clean);
  if (chId) {
    const byId = guild.channels.cache.get(chId);
    if (!byId || !allowedTypes.has(byId.type) || !canMemberViewChannel(byId, member, guild)) {
      return { ok: false, error: `${label} introuvable ou type non supporte : ${rawRef}` };
    }
    return { ok: true, channel: byId, channelId: byId.id };
  }

  const managed = findManagedChannelByName(guild, clean);
  if (managed && allowedTypes.has(managed.type) && canMemberViewChannel(managed, member, guild)) {
    return { ok: true, channel: managed, channelId: managed.id };
  }

  if (allowedTypes.has(ChannelType.GuildCategory)) {
    const cat = findCategoryByName(guild, clean);
    if (cat && canMemberViewChannel(cat, member, guild)) {
      return { ok: true, channel: cat, channelId: cat.id };
    }
  }

  const lower = clean.toLowerCase();
  const sanitized = sanitizeChannelName(clean);
  const normalized = normalizeText(clean);
  const candidates = Array.from(guild.channels.cache.values()).filter(
    (c) => allowedTypes.has(c.type) && canMemberViewChannel(c, member, guild)
  );
  const matched =
    candidates.find((c) => c.name.toLowerCase() === lower) ||
    (sanitized && candidates.find((c) => c.name.toLowerCase() === sanitized)) ||
    candidates.find((c) => normalizeText(c.name) === normalized) ||
    (sanitized && candidates.find((c) => sanitizeChannelName(c.name) === sanitized)) ||
    null;

  if (!matched) {
    return { ok: false, error: `${label} introuvable ou type non supporte : ${rawRef}` };
  }
  return { ok: true, channel: matched, channelId: matched.id };
}

function resolveAutoModRoleList(
  guild,
  rawList,
  { rejectEveryone = true, allowMissingIds = false } = {}
) {
  const items = parseRefArray(rawList);
  const roles = [];
  const roleIds = [];
  const seen = new Set();

  for (const item of items) {
    const rawStr = String(item || '').trim();
    if (!rawStr) continue;
    const norm = normalizeText(rawStr);
    const id = extractSnowflakeId(rawStr);
    if (norm === '@everyone' || norm === 'everyone' || (id && guild?.id && id === guild.id)) {
      if (rejectEveryone) {
        return {
          ok: false,
          securityAlert: true,
          error: '🛡️ Securite : impossible d exempter le role @everyone dans AutoMod.',
        };
      }
      continue;
    }
    const role = findRoleByName(guild, rawStr);
    if (!role) {
      if (allowMissingIds && id) {
        if (!seen.has(id)) {
          seen.add(id);
          roleIds.push(id);
        }
        continue;
      }
      return { ok: false, error: 'Role introuvable : ' + rawStr };
    }
    if (!seen.has(role.id)) {
      seen.add(role.id);
      roles.push(role);
      roleIds.push(role.id);
    }
  }

  return { ok: true, roles, roleIds };
}

function resolveAutoModExemptChannelsList(
  guild,
  rawList,
  member,
  { allowMissingIds = false } = {}
) {
  const items = parseRefArray(rawList);
  const channelIds = [];
  const seen = new Set();

  for (const item of items) {
    const rawStr = String(item || '').trim();
    if (!rawStr) continue;
    const res = resolveAutoModChannelInput(
      guild,
      rawStr,
      member,
      AUTOMOD_EXEMPT_CHANNEL_TYPES,
      'Salon ou categorie exempte'
    );
    if (!res.ok) {
      const id = extractSnowflakeId(rawStr);
      if (allowMissingIds && id) {
        if (!seen.has(id)) {
          seen.add(id);
          channelIds.push(id);
        }
        continue;
      }
      return res;
    }
    if (!seen.has(res.channelId)) {
      seen.add(res.channelId);
      channelIds.push(res.channelId);
    }
  }

  return { ok: true, channelIds };
}

function formatAutoModActionsSummary(guild, actions) {
  return (Array.isArray(actions) ? actions : [])
    .map((a) => {
      if (a.type === AutoModerationActionType.SendAlertMessage && a.metadata?.channel) {
        const ch = guild?.channels?.cache?.get?.(a.metadata.channel);
        return ch ? `Alerte (#${ch.name})` : `Alerte (${a.metadata.channel})`;
      }
      if (a.type === AutoModerationActionType.Timeout && a.metadata?.durationSeconds) {
        return `Timeout (${a.metadata.durationSeconds}s)`;
      }
      return getActionTypeLabel(a.type);
    })
    .join(', ');
}

async function listAutoModRulesTool(guild, member) {
  if (!canMemberManageAutoMod(guild, member)) {
    return {
      ok: false,
      error:
        'Permission Gerer le serveur (ManageGuild) requise pour consulter les regles AutoMod.',
    };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  if (typeof guild?.autoModerationRules?.fetch !== 'function') {
    return {
      ok: false,
      error: 'Lecture des regles AutoMod indisponible sur ce client Discord.',
    };
  }

  const rules = await fetchAutoModRules(guild);
  return {
    ok: true,
    containsPrivateData: true,
    result: formatAutoModRulesSummary(guild, rules, { member, canMemberViewChannel }),
  };
}

async function createAutoModRuleTool(
  args,
  guild,
  member,
  { mode, userText, client = null, actionLogsImpl = actionLogs }
) {
  const rawName = String(args.name || '').trim();
  if (!rawName) {
    return { ok: false, error: 'Il manque le nom ("name") de la regle AutoMod.' };
  }
  if (rawName.length > MAX_RULE_NAME_LEN) {
    return {
      ok: false,
      error: `Le nom de la regle AutoMod depasse ${MAX_RULE_NAME_LEN} caracteres (${rawName.length}).`,
    };
  }

  const triggerRes = resolveTriggerType(args.trigger_type ?? args.triggerType);
  if (!triggerRes.ok) return triggerRes;

  const triggerType = triggerRes.type;
  const eventType = getEventTypeForTrigger(triggerType);

  const metaRes = buildTriggerMetadata({ triggerType, args, isEdit: false });
  if (!metaRes.ok) return metaRes;

  const actionsRes = buildActionsPayload({
    triggerType,
    args,
    isEdit: false,
    resolveAlertChannel: (rawCh) =>
      resolveAutoModChannelInput(
        guild,
        rawCh,
        member,
        AUTOMOD_ALERT_CHANNEL_TYPES,
        'Salon d alerte AutoMod'
      ),
  });
  if (!actionsRes.ok) return actionsRes;

  let enabledVal = true;
  if (args.enabled !== undefined) {
    const parsedEnabled = parseOptionalBoolean(args.enabled);
    if (parsedEnabled === undefined) {
      return { ok: false, error: 'Parametre "enabled" invalide (true ou false attendu).' };
    }
    enabledVal = parsedEnabled;
  }

  let exemptRoleIds = [];
  if (args.exempt_roles !== undefined && args.exempt_roles !== null) {
    const roleRes = resolveAutoModRoleList(guild, args.exempt_roles, { rejectEveryone: true });
    if (!roleRes.ok) return roleRes;
    exemptRoleIds = roleRes.roleIds;
    if (exemptRoleIds.length > MAX_EXEMPT_ROLES) {
      return {
        ok: false,
        error: `Maximum ${MAX_EXEMPT_ROLES} roles exemptes autorises par Discord.`,
      };
    }
  }

  let exemptChannelIds = [];
  if (args.exempt_channels !== undefined && args.exempt_channels !== null) {
    const chanRes = resolveAutoModExemptChannelsList(guild, args.exempt_channels, member);
    if (!chanRes.ok) return chanRes;
    exemptChannelIds = chanRes.channelIds;
    if (exemptChannelIds.length > MAX_EXEMPT_CHANNELS) {
      return {
        ok: false,
        error: `Maximum ${MAX_EXEMPT_CHANNELS} salons exemptes autorises par Discord.`,
      };
    }
  }

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  if (
    typeof guild?.autoModerationRules?.fetch !== 'function' ||
    typeof guild?.autoModerationRules?.create !== 'function'
  ) {
    return {
      ok: false,
      error: 'Creation de regles AutoMod indisponible sur ce client Discord.',
    };
  }

  const existingRules = await fetchAutoModRules(guild);
  const sameTriggerRules = existingRules.filter(
    (r) => (r.triggerType ?? r.trigger_type) === triggerType
  );
  const quota = AUTOMOD_TRIGGER_QUOTAS[triggerType] || 1;
  let evictCandidate = null;

  if (sameTriggerRules.length >= quota) {
    evictCandidate = pickOldestArchivedRule(sameTriggerRules);
    if (!evictCandidate) {
      return {
        ok: false,
        error:
          `Quota Discord atteint pour ${triggerRes.label} (${sameTriggerRules.length}/${quota}) ` +
          'et aucune regle archivee ([Archivé]) n est disponible pour rotation automatique.',
      };
    }
  }

  const summaryLines = [
    'Declencheur : ' + triggerRes.label,
    'Statut : ' + (enabledVal ? 'Active' : 'Desactivee'),
    'Actions : ' + formatAutoModActionsSummary(guild, actionsRes.actions),
  ];
  if (exemptRoleIds.length > 0) summaryLines.push('Roles exemptes : ' + exemptRoleIds.length);
  if (exemptChannelIds.length > 0) summaryLines.push('Salons exemptes : ' + exemptChannelIds.length);
  if (evictCandidate) {
    summaryLines.push(
      `⚠️ Quota atteint (${sameTriggerRules.length}/${quota}) : la regle archivee "${evictCandidate.name}" sera exportee en .md dans les logs puis supprimee pour liberer un emplacement.`
    );
  }

  const auth = authorizeAction({
    toolName: 'create_automod_rule',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageGuild',
    title: 'Creer la regle AutoMod "' + rawName + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  let evictedSnapshot = null;
  let exportedFilename = null;

  if (evictCandidate) {
    if (typeof guild.autoModerationRules.delete !== 'function') {
      return {
        ok: false,
        error: 'Suppression AutoMod indisponible pour effectuer la rotation de quota.',
      };
    }
    const reasonText = `Quota Discord atteint (${sameTriggerRules.length}/${quota}) lors de la creation de "${rawName}"`;
    exportedFilename = sanitizeAutoModExportFilename(evictCandidate.name);
    const markdown = buildArchivedAutoModRuleExportMarkdown(guild, evictCandidate, {
      reason: reasonText,
      actorId: member?.id || null,
      replacementRuleName: rawName,
    });

    const exportRes = await actionLogsImpl.logAutoModRuleArchiveExport({
      guild,
      client,
      rule: evictCandidate,
      filename: exportedFilename,
      markdown,
      reason: reasonText,
      actorId: member?.id || null,
      replacementRuleName: rawName,
    });

    if (!exportRes || !exportRes.ok) {
      return {
        ok: false,
        error:
          `Quota AutoMod atteint (${sameTriggerRules.length}/${quota}) : impossible d exporter la regle archivee "${evictCandidate.name}" en .md dans les logs (` +
          (exportRes?.reason || exportRes?.error || 'logs desactives ou indisponibles') +
          '). Aucune regle n a ete supprimee. Configure /logs set ou /logs webhook, ou supprime manuellement une regle existante.',
      };
    }

    evictedSnapshot = serializeAutoModRuleSnapshot(evictCandidate);
    await guild.autoModerationRules.delete(
      evictCandidate.id,
      'Liberation quota AutoMod apres export .md dans les logs via CIVIS'
    );
  }

  const createPayload = {
    name: rawName,
    eventType,
    triggerType,
    ...(metaRes.triggerMetadata !== undefined ? { triggerMetadata: metaRes.triggerMetadata } : {}),
    actions: actionsRes.actions,
    enabled: enabledVal,
    ...(exemptRoleIds.length > 0 ? { exemptRoles: exemptRoleIds } : {}),
    ...(exemptChannelIds.length > 0 ? { exemptChannels: exemptChannelIds } : {}),
    reason: 'Creation regle AutoMod via CIVIS',
  };

  let created;
  try {
    created = await guild.autoModerationRules.create(createPayload);
  } catch (err) {
    let rollbackNote = '';
    if (evictedSnapshot) {
      try {
        const { id: _ignoredId, ...restorePayload } = evictedSnapshot;
        await guild.autoModerationRules.create({
          ...restorePayload,
          reason: 'Restauration automatique apres echec creation AutoMod via CIVIS',
        });
        rollbackNote =
          ` La regle archivee "${evictedSnapshot.name}" a ete restauree automatiquement (et sa sauvegarde .md reste dans les logs).`;
      } catch {
        rollbackNote =
          ` La sauvegarde .md de "${evictedSnapshot.name}" est disponible dans les logs (${exportedFilename}).`;
      }
    }
    return {
      ok: false,
      error: 'Echec de creation de la regle AutoMod : ' + (err?.message || String(err)) + rollbackNote,
    };
  }

  const rotationNote = evictedSnapshot
    ? `\n📦 Quota atteint (${sameTriggerRules.length}/${quota}) : l ancienne regle archivee "${evictedSnapshot.name}" a ete exportee en \`${exportedFilename}\` dans les logs puis supprimee.`
    : '';

  return {
    ok: true,
    createdAutoModRuleId: created.id,
    ...(evictedSnapshot
      ? {
          evictedArchivedRuleId: evictedSnapshot.id,
          exportedArchiveFilename: exportedFilename,
        }
      : {}),
    undo: {
      kind: 'delete_automod_rule',
      ruleId: created.id,
      restoredArchivedSnapshot: evictedSnapshot || null,
      label: `Supprimer la regle AutoMod creee "${created.name || rawName}"`,
    },
    result:
      `Regle AutoMod "${created.name || rawName}" creee avec succes (id: ${created.id}).\n` +
      `Declencheur : ${triggerRes.label}\n` +
      `Statut : ${enabledVal ? 'Active' : 'Desactivee'}\n` +
      `Actions : ${formatAutoModActionsSummary(guild, actionsRes.actions)}` +
      rotationNote,
  };
}

async function modifyAutoModRuleTool(args, guild, member, { mode, userText }) {
  const rawQuery = String(args.rule || '').trim();
  if (!rawQuery) {
    return { ok: false, error: 'Il manque le nom ou l ID de la regle AutoMod a modifier ("rule").' };
  }

  const botPreCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botPreCheck.ok) return { ok: false, error: botPreCheck.error };

  if (
    typeof guild?.autoModerationRules?.fetch !== 'function' ||
    typeof guild?.autoModerationRules?.edit !== 'function'
  ) {
    return {
      ok: false,
      error: 'Modification des regles AutoMod indisponible sur ce client Discord.',
    };
  }

  const rules = await fetchAutoModRules(guild);
  const match = findAutoModRule(rules, rawQuery);
  if (match.ambiguous) {
    return {
      ok: false,
      error: `Plusieurs regles AutoMod correspondent a "${rawQuery}". Utilise son ID exact.`,
    };
  }
  if (!match.found) {
    return { ok: false, error: `Regle AutoMod introuvable : "${rawQuery}".` };
  }

  const rule = match.found;
  const triggerType = rule.triggerType ?? rule.trigger_type;

  const rawNewTrigger = args.trigger_type ?? args.triggerType;
  if (rawNewTrigger !== undefined && String(rawNewTrigger).trim() !== '') {
    const tr = resolveTriggerType(rawNewTrigger);
    if (!tr.ok) return tr;
    if (tr.type !== triggerType) {
      return {
        ok: false,
        error:
          'Discord ne permet pas de changer le type de declencheur (trigger_type) d une regle AutoMod existante. Cree une nouvelle regle ou archive celle-ci.',
      };
    }
  }

  const prevSnapshot = serializeAutoModRuleSnapshot(rule);
  const editPayload = {};
  const summaryLines = [];

  if (args.new_name !== undefined && String(args.new_name).trim() !== '') {
    const cleanNewName = String(args.new_name).trim();
    if (cleanNewName.length > MAX_RULE_NAME_LEN) {
      return {
        ok: false,
        error: `Le nouveau nom depasse ${MAX_RULE_NAME_LEN} caracteres (${cleanNewName.length}).`,
      };
    }
    if (cleanNewName !== prevSnapshot.name) {
      editPayload.name = cleanNewName;
      summaryLines.push('Nouveau nom : ' + cleanNewName);
    }
  }

  if (args.enabled !== undefined) {
    const parsedEnabled = parseOptionalBoolean(args.enabled);
    if (parsedEnabled === undefined) {
      return { ok: false, error: 'Parametre "enabled" invalide (true ou false attendu).' };
    }
    if (parsedEnabled !== prevSnapshot.enabled) {
      editPayload.enabled = parsedEnabled;
      summaryLines.push('Statut : ' + (parsedEnabled ? 'Active' : 'Desactivee'));
    }
  }

  const metaRes = buildTriggerMetadata({
    triggerType,
    args,
    existingMeta: prevSnapshot.triggerMetadata,
    isEdit: true,
  });
  if (!metaRes.ok) return metaRes;
  if (metaRes.changed && metaRes.triggerMetadata !== undefined) {
    editPayload.triggerMetadata = metaRes.triggerMetadata;
    summaryLines.push('Filtres / declencheur mis a jour');
  }

  const actionsRes = buildActionsPayload({
    triggerType,
    args,
    existingActions: prevSnapshot.actions,
    isEdit: true,
    resolveAlertChannel: (rawCh) =>
      resolveAutoModChannelInput(
        guild,
        rawCh,
        member,
        AUTOMOD_ALERT_CHANNEL_TYPES,
        'Salon d alerte AutoMod'
      ),
  });
  if (!actionsRes.ok) return actionsRes;
  if (actionsRes.changed) {
    editPayload.actions = actionsRes.actions;
    summaryLines.push('Actions : ' + formatAutoModActionsSummary(guild, actionsRes.actions));
  }

  const hasExemptRolesChange =
    args.exempt_roles !== undefined ||
    args.add_exempt_roles !== undefined ||
    args.remove_exempt_roles !== undefined;
  if (hasExemptRolesChange) {
    let replaceRoles;
    if (args.exempt_roles !== undefined) {
      if (
        args.exempt_roles === null ||
        (Array.isArray(args.exempt_roles) && args.exempt_roles.length === 0) ||
        (typeof args.exempt_roles === 'string' && args.exempt_roles.trim() === '')
      ) {
        replaceRoles = [];
      } else {
        const res = resolveAutoModRoleList(guild, args.exempt_roles, { rejectEveryone: true });
        if (!res.ok) return res;
        replaceRoles = res.roleIds;
      }
    }
    let addRoles;
    if (args.add_exempt_roles !== undefined) {
      const res = resolveAutoModRoleList(guild, args.add_exempt_roles, { rejectEveryone: true });
      if (!res.ok) return res;
      addRoles = res.roleIds;
    }
    let removeRoles;
    if (args.remove_exempt_roles !== undefined) {
      const res = resolveAutoModRoleList(guild, args.remove_exempt_roles, {
        rejectEveryone: false,
        allowMissingIds: true,
      });
      if (!res.ok) return res;
      removeRoles = res.roleIds;
    }

    const nextExemptRoles = applyIncrementalList(prevSnapshot.exemptRoles, {
      replace: replaceRoles,
      add: addRoles,
      remove: removeRoles,
      caseInsensitive: false,
    });
    if (nextExemptRoles.length > MAX_EXEMPT_ROLES) {
      return {
        ok: false,
        error: `Maximum ${MAX_EXEMPT_ROLES} roles exemptes autorises par Discord.`,
      };
    }
    if (JSON.stringify(nextExemptRoles) !== JSON.stringify(prevSnapshot.exemptRoles)) {
      editPayload.exemptRoles = nextExemptRoles;
      summaryLines.push(`Roles exemptes : ${nextExemptRoles.length}`);
    }
  }

  const hasExemptChansChange =
    args.exempt_channels !== undefined ||
    args.add_exempt_channels !== undefined ||
    args.remove_exempt_channels !== undefined;
  if (hasExemptChansChange) {
    let replaceChans;
    if (args.exempt_channels !== undefined) {
      if (
        args.exempt_channels === null ||
        (Array.isArray(args.exempt_channels) && args.exempt_channels.length === 0) ||
        (typeof args.exempt_channels === 'string' && args.exempt_channels.trim() === '')
      ) {
        replaceChans = [];
      } else {
        const res = resolveAutoModExemptChannelsList(guild, args.exempt_channels, member);
        if (!res.ok) return res;
        replaceChans = res.channelIds;
      }
    }
    let addChans;
    if (args.add_exempt_channels !== undefined) {
      const res = resolveAutoModExemptChannelsList(guild, args.add_exempt_channels, member);
      if (!res.ok) return res;
      addChans = res.channelIds;
    }
    let removeChans;
    if (args.remove_exempt_channels !== undefined) {
      const res = resolveAutoModExemptChannelsList(guild, args.remove_exempt_channels, member, {
        allowMissingIds: true,
      });
      if (!res.ok) return res;
      removeChans = res.channelIds;
    }

    const nextExemptChannels = applyIncrementalList(prevSnapshot.exemptChannels, {
      replace: replaceChans,
      add: addChans,
      remove: removeChans,
      caseInsensitive: false,
    });
    if (nextExemptChannels.length > MAX_EXEMPT_CHANNELS) {
      return {
        ok: false,
        error: `Maximum ${MAX_EXEMPT_CHANNELS} salons exemptes autorises par Discord.`,
      };
    }
    if (JSON.stringify(nextExemptChannels) !== JSON.stringify(prevSnapshot.exemptChannels)) {
      editPayload.exemptChannels = nextExemptChannels;
      summaryLines.push(`Salons exemptes : ${nextExemptChannels.length}`);
    }
  }

  if (Object.keys(editPayload).length === 0) {
    return {
      ok: false,
      error: `Aucune modification demandee pour la regle AutoMod "${rule.name}".`,
    };
  }

  const auth = authorizeAction({
    toolName: 'modify_automod_rule',
    args: { ...args, rule: rule.id },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageGuild',
    title: 'Modifier la regle AutoMod "' + rule.name + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  await guild.autoModerationRules.edit(rule.id, {
    ...editPayload,
    reason: 'Modification regle AutoMod via CIVIS',
  });

  const { id: _ignoredId, triggerType: _ignoredTt, ...undoPrev } = prevSnapshot;
  return {
    ok: true,
    undo: {
      kind: 'restore_automod_rule',
      ruleId: rule.id,
      prevState: undoPrev,
      label: `Restaurer la regle AutoMod "${prevSnapshot.name}"`,
    },
    result:
      `Regle AutoMod "${editPayload.name || rule.name}" modifiee avec succes.\n` +
      'Modifications : ' +
      summaryLines.join(', '),
  };
}

async function archiveAutoModRule(guild, ruleId) {
  if (!guild?.autoModerationRules?.edit) {
    return { ok: false, error: 'Gestion AutoMod indisponible sur ce client Discord.' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  let rule = guild.autoModerationRules.cache?.get?.(ruleId) || null;
  if (!rule && typeof guild.autoModerationRules.fetch === 'function') {
    try {
      const rules = await fetchAutoModRules(guild);
      rule = rules.find((r) => String(r.id || '') === String(ruleId)) || null;
    } catch {
      rule = null;
    }
  }
  if (!rule) {
    return { ok: false, error: 'La regle AutoMod a archiver est introuvable.' };
  }

  if (isArchivedAutoModRule(rule)) {
    return {
      ok: true,
      alreadyArchived: true,
      archivedName: rule.name,
      result:
        'La regle AutoMod "' +
        rule.name +
        '" est deja archivee (desactivee).\n' +
        'Note : elle reste comptabilisee dans les quotas Discord et sera exportee en .md dans les logs puis supprimee automatiquement si le quota est atteint lors d une future creation.',
    };
  }

  const archivedName = String(rule.name || '').startsWith(ARCHIVED_AUTOMOD_PREFIX)
    ? String(rule.name).slice(0, MAX_RULE_NAME_LEN)
    : (ARCHIVED_AUTOMOD_PREFIX + String(rule.name || '')).slice(0, MAX_RULE_NAME_LEN);

  const prevState = {
    name: rule.name,
    enabled: Boolean(rule.enabled),
  };

  await guild.autoModerationRules.edit(rule.id, {
    name: archivedName,
    enabled: false,
    reason: 'Archivage regle AutoMod via CIVIS',
  });

  return {
    ok: true,
    archivedName,
    undo: {
      kind: 'restore_automod_rule',
      ruleId: rule.id,
      prevState,
      label: `Desarchiver la regle AutoMod "${prevState.name}"`,
    },
    result:
      'Regle AutoMod mise en quarantaine sous "' +
      archivedName +
      '" (desactivee ; filtres, actions et exemptions conserves).\n' +
      'Note : elle reste comptabilisee dans les quotas Discord ; si le quota est atteint lors d une future creation, CIVIS l exportera en .md dans les logs avant de la supprimer.',
  };
}

async function archiveAutoModRuleTool(args, guild, member, { mode, userText }) {
  const rawQuery = String(args.rule || '').trim();
  if (!rawQuery) {
    return { ok: false, error: 'Il manque le nom ou l ID de la regle AutoMod a archiver ("rule").' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botCheck.ok) return { ok: false, error: botCheck.error };

  if (
    typeof guild?.autoModerationRules?.fetch !== 'function' ||
    typeof guild?.autoModerationRules?.edit !== 'function'
  ) {
    return { ok: false, error: 'Archivage AutoMod indisponible sur ce client Discord.' };
  }

  const rules = await fetchAutoModRules(guild);
  const match = findAutoModRule(rules, rawQuery);
  if (match.ambiguous) {
    return {
      ok: false,
      error: `Plusieurs regles AutoMod correspondent a "${rawQuery}". Utilise son ID exact.`,
    };
  }
  if (!match.found) {
    return { ok: false, error: `Regle AutoMod introuvable : "${rawQuery}".` };
  }

  const rule = match.found;
  const auth = authorizeAction({
    toolName: 'archive_automod_rule',
    args: { ...args, rule: rule.id },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageGuild',
    title: 'Archiver la regle AutoMod "' + rule.name + '"',
    summaryLines: [
      'Regle : "' + rule.name + '" (' + rule.id + ')',
      'Declencheur : ' + getTriggerTypeLabel(rule.triggerType ?? rule.trigger_type),
      'Action : desactiver et renommer [Archivé] en conservant filtres et actions',
    ],
  });
  if (!auth.ok) return auth;

  return await archiveAutoModRule(guild, rule.id);
}

async function deleteAutoModRuleTool(args, guild, member, { mode, userText, confirmed = false }) {
  const rawQuery = String(args.rule || '').trim();
  if (!rawQuery) {
    return { ok: false, error: 'Il manque le nom ou l ID de la regle AutoMod a supprimer ("rule").' };
  }

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageGuild',
  });
  if (!botCheck.ok) return { ok: false, error: botCheck.error };

  if (
    typeof guild?.autoModerationRules?.fetch !== 'function' ||
    typeof guild?.autoModerationRules?.delete !== 'function'
  ) {
    return { ok: false, error: 'Suppression AutoMod indisponible sur ce client Discord.' };
  }

  const rules = await fetchAutoModRules(guild);
  const match = findAutoModRule(rules, rawQuery);
  if (match.ambiguous) {
    return {
      ok: false,
      error: `Plusieurs regles AutoMod correspondent a "${rawQuery}". Utilise son ID exact.`,
    };
  }
  if (!match.found) {
    return { ok: false, error: `Regle AutoMod introuvable : "${rawQuery}".` };
  }

  const rule = match.found;
  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermission: 'ManageGuild',
  });

  const summaryLines = [
    'Regle : "' + rule.name + '" (' + rule.id + ')',
    'Declencheur : ' + getTriggerTypeLabel(rule.triggerType ?? rule.trigger_type),
    'Statut : ' + (rule.enabled ? 'Active' : 'Desactivee'),
  ];

  if (!memberCheck.authorized) {
    if (confirmed) {
      return { ok: false, error: memberCheck.reason };
    }
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'permission_delete',
        toolName: 'delete_automod_rule',
        args: { ...args, rule: rule.id },
        userText,
        mode,
        title: 'Supprimer la regle AutoMod "' + rule.name + '"',
        summaryLines: [
          ...summaryLines,
          'Sans validation par un membre autorise, la demande expirera sans modifier la regle.',
        ],
        requiredPermission: 'ManageGuild',
        requiredPermissionLabel: getPermissionLabel('ManageGuild'),
        targetChannelId: null,
        targetRoleId: null,
        targetAutoModRuleId: rule.id,
        requestedPermFlags: [],
        reason: memberCheck.reason,
        onTimeoutAction: 'ignore',
      },
    };
  }

  if (!confirmed) {
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'confirm_delete',
        toolName: 'delete_automod_rule',
        args: { ...args, rule: rule.id },
        userText,
        mode,
        title: 'Supprimer la regle AutoMod "' + rule.name + '"',
        summaryLines: [
          ...summaryLines,
          'Sans confirmation dans 30s, la regle sera archivee ([Archivé] et desactivee) sans perte de configuration.',
        ],
        requiredPermission: 'ManageGuild',
        requiredPermissionLabel: getPermissionLabel('ManageGuild'),
        targetChannelId: null,
        targetRoleId: null,
        targetAutoModRuleId: rule.id,
        requestedPermFlags: [],
        reason: 'Confirmation obligatoire avant suppression definitive.',
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS,
        onTimeoutAction: 'archive_automod_rule',
      },
    };
  }

  const deletedSnapshot = serializeAutoModRuleSnapshot(rule);
  await guild.autoModerationRules.delete(rule.id, 'Suppression confirmee via CIVIS');

  return {
    ok: true,
    deletedAutoModRuleId: rule.id,
    undo: {
      kind: 'recreate_automod_rule',
      snapshot: deletedSnapshot,
      label: `Recreer la regle AutoMod supprimee "${rule.name}"`,
    },
    result: `Regle AutoMod "${rule.name}" supprimee avec succes.`,
  };
}

async function listEventsTool(guild, member) {
  if (
    !guild?.scheduledEvents ||
    (typeof guild.scheduledEvents.fetch !== 'function' && !guild.scheduledEvents.cache)
  ) {
    return {
      ok: false,
      error: 'Lecture des evenements planifies indisponible sur ce client Discord.',
    };
  }

  const events = await fetchGuildEvents(guild);
  const visibleEvents = events.filter((ev) =>
    canMemberViewEvent(ev, member, guild, canMemberViewChannel)
  );
  const containsPrivateData = visibleEvents.some((ev) => {
    const ch = (ev?.channelId ? guild.channels?.cache?.get?.(ev.channelId) : null) || ev?.channel || null;
    return Boolean(ch && !isChannelPubliclyVisible(ch, guild));
  });
  return {
    ok: true,
    containsPrivateData,
    result: formatEventsSummary(guild, events, { member, canMemberViewChannel }),
  };
}

async function createEventTool(args, guild, member, { mode, userText }) {
  if (typeof guild?.scheduledEvents?.create !== 'function') {
    return {
      ok: false,
      error: 'Creation d evenements planifies indisponible sur ce client Discord.',
    };
  }

  const rawTitle = extractEventTitleArg(args, { isEdit: false });
  const title = String(rawTitle || '').trim();
  if (!title) {
    return { ok: false, error: 'Il manque le titre de l evenement ("title").' };
  }
  if (title.length > MAX_EVENT_NAME_LEN) {
    return {
      ok: false,
      error:
        'Le titre de l evenement depasse ' +
        MAX_EVENT_NAME_LEN +
        ' caracteres (' +
        title.length +
        ').',
    };
  }

  let description = null;
  if (args.description !== undefined && args.description !== null && String(args.description).trim() !== '') {
    description = String(args.description).trim();
    if (description.length > MAX_EVENT_DESC_LEN) {
      return {
        ok: false,
        error:
          'La description de l evenement depasse ' +
          MAX_EVENT_DESC_LEN +
          ' caracteres (' +
          description.length +
          ').',
      };
    }
  }

  const locRes = resolveEventLocationInput({
    guild,
    member,
    canMemberViewChannel,
    rawLocation: args.location,
    rawChannel: args.channel,
    rawEntityType: extractEventEntityTypeArg(args),
  });
  if (!locRes.ok) return locRes;

  const rawStart = extractEventStartArg(args);
  if (rawStart === undefined || rawStart === null || String(rawStart).trim() === '') {
    return { ok: false, error: 'Il manque la date et heure de debut ("start_time").' };
  }
  const parsedStart = parseEventDateTime(rawStart);
  if (!parsedStart.ok) return parsedStart;

  const nowMs = Date.now();
  if (parsedStart.timestampMs <= nowMs) {
    return { ok: false, error: 'La date et heure de debut doit etre dans le futur.' };
  }
  if (parsedStart.timestampMs - nowMs > MAX_FUTURE_HORIZON_MS) {
    return {
      ok: false,
      error: 'La date de debut ne peut pas depasser 5 ans dans le futur.',
    };
  }

  const rawEnd = extractEventEndArg(args);
  const hasEnd = rawEnd !== undefined && rawEnd !== null && String(rawEnd).trim() !== '';
  if (locRes.entityType === GuildScheduledEventEntityType.External && !hasEnd) {
    return {
      ok: false,
      error:
        'Une date et heure de fin ("end_time") est obligatoire pour un evenement en lieu externe.',
    };
  }

  let parsedEnd = null;
  if (hasEnd) {
    parsedEnd = parseEventDateTime(rawEnd, { referenceStart: parsedStart.date });
    if (!parsedEnd.ok) return parsedEnd;
    if (parsedEnd.timestampMs <= parsedStart.timestampMs) {
      return {
        ok: false,
        error: 'La date et heure de fin doit etre posterieure a la date de debut.',
      };
    }
    if (parsedEnd.timestampMs - nowMs > MAX_FUTURE_HORIZON_MS) {
      return {
        ok: false,
        error: 'La date de fin ne peut pas depasser 5 ans dans le futur.',
      };
    }
  }

  const summaryLines = [
    'Titre : ' + title,
    'Lieu (' + getEventEntityTypeLabel(locRes.entityType) + ') : ' + locRes.displayLocation,
    'Debut : ' + formatEventDateDisplay(parsedStart.date),
  ];
  if (parsedEnd) {
    summaryLines.push('Fin : ' + formatEventDateDisplay(parsedEnd.date));
  }
  if (description) {
    summaryLines.push(
      'Description : ' +
        (description.length > 100 ? description.slice(0, 97) + '...' : description)
    );
  }

  const auth = authorizeAction({
    toolName: 'create_event',
    args,
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageEvents',
    targetChannel: locRes.channel || null,
    title: 'Creer l evenement "' + title + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const createPayload = {
    name: title,
    privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly,
    entityType: locRes.entityType,
    scheduledStartTime: parsedStart.date,
    reason: 'Creation via CIVIS',
  };
  if (parsedEnd) createPayload.scheduledEndTime = parsedEnd.date;
  if (description) createPayload.description = description;
  if (locRes.entityType === GuildScheduledEventEntityType.External) {
    createPayload.entityMetadata = locRes.entityMetadata;
  } else {
    createPayload.channel = locRes.channelId;
  }

  const created = await guild.scheduledEvents.create(createPayload);
  const createdId = created?.id || null;
  const createdTitle = created?.name || title;

  return {
    ok: true,
    createdEventId: createdId,
    undo: createdId
      ? {
          kind: 'delete_event',
          eventId: createdId,
          label: `Supprimer l evenement cree "${createdTitle}"`,
        }
      : null,
    result:
      'Evenement cree avec succes.\n' +
      'Titre : ' +
      createdTitle +
      '\n' +
      (createdId ? 'ID : ' + createdId + '\n' : '') +
      'Lieu (' +
      getEventEntityTypeLabel(locRes.entityType) +
      ') : ' +
      locRes.displayLocation +
      '\n' +
      'Debut : ' +
      formatEventDateDisplay(parsedStart.date) +
      (parsedEnd ? '\nFin : ' + formatEventDateDisplay(parsedEnd.date) : '') +
      (description ? '\nDescription : ' + description : ''),
  };
}

async function modifyEventTool(args, guild, member, { mode, userText }) {
  const rawRef = extractEventRefArg(args, { allowTitleFallback: false });
  if (!String(rawRef || '').trim()) {
    return {
      ok: false,
      error: 'Il manque l ID ou le titre de l evenement a modifier ("event").',
    };
  }

  if (
    !guild?.scheduledEvents ||
    (typeof guild.scheduledEvents.fetch !== 'function' && !guild.scheduledEvents.cache)
  ) {
    return {
      ok: false,
      error: 'Modification d evenements planifies indisponible sur ce client Discord.',
    };
  }

  const events = await fetchGuildEvents(guild);
  const match = findGuildEvent(events, rawRef, { guild, member, canMemberViewChannel });
  if (match.ambiguous) {
    return {
      ok: false,
      error: `Plusieurs evenements correspondent a "${rawRef}". Utilise son ID exact.`,
    };
  }
  if (!match.found) {
    return { ok: false, error: `Evenement introuvable : "${rawRef}".` };
  }

  const event = match.found;
  if (typeof guild.scheduledEvents.edit !== 'function' && typeof event.edit !== 'function') {
    return {
      ok: false,
      error: 'Modification d evenements planifies indisponible sur ce client Discord.',
    };
  }

  if (
    event.status === GuildScheduledEventStatus.Completed ||
    event.status === GuildScheduledEventStatus.Canceled
  ) {
    return {
      ok: false,
      error: 'Impossible de modifier un evenement termine ou annule.',
    };
  }

  const updates = {};
  const summaryLines = [];

  const rawNewTitle = extractEventTitleArg(args, { isEdit: true });
  if (rawNewTitle !== undefined) {
    const cleanTitle = String(rawNewTitle ?? '').trim();
    if (!cleanTitle) {
      return { ok: false, error: 'Le nouveau titre de l evenement ne peut pas etre vide.' };
    }
    if (cleanTitle.length > MAX_EVENT_NAME_LEN) {
      return {
        ok: false,
        error:
          'Le titre de l evenement depasse ' +
          MAX_EVENT_NAME_LEN +
          ' caracteres (' +
          cleanTitle.length +
          ').',
      };
    }
    updates.name = cleanTitle;
    summaryLines.push('Nouveau titre : ' + cleanTitle);
  }

  if (args.description !== undefined) {
    if (args.description === null || String(args.description).trim() === '') {
      updates.description = null;
      summaryLines.push('Description : (effacee)');
    } else {
      const cleanDesc = String(args.description).trim();
      if (cleanDesc.length > MAX_EVENT_DESC_LEN) {
        return {
          ok: false,
          error:
            'La description de l evenement depasse ' +
            MAX_EVENT_DESC_LEN +
            ' caracteres (' +
            cleanDesc.length +
            ').',
        };
      }
      updates.description = cleanDesc;
      summaryLines.push(
        'Description : ' +
          (cleanDesc.length > 100 ? cleanDesc.slice(0, 97) + '...' : cleanDesc)
      );
    }
  }

  let nextEntityType = event.entityType ?? event.entity_type;
  let nextChannel = null;
  const rawEntityType = extractEventEntityTypeArg(args);
  const hasLocationUpdate =
    args.location !== undefined || args.channel !== undefined || rawEntityType !== undefined;

  if (hasLocationUpdate) {
    const locRes = resolveEventLocationInput({
      guild,
      member,
      canMemberViewChannel,
      rawLocation: args.location,
      rawChannel: args.channel,
      rawEntityType,
    });
    if (!locRes.ok) return locRes;

    if (
      event.status === GuildScheduledEventStatus.Active &&
      locRes.entityType !== nextEntityType
    ) {
      return {
        ok: false,
        error: 'Impossible de changer le type de lieu d un evenement deja en cours.',
      };
    }

    if (locRes.entityType === GuildScheduledEventEntityType.External) {
      if (nextEntityType !== GuildScheduledEventEntityType.External) {
        updates.entityType = GuildScheduledEventEntityType.External;
        updates.channel = null;
      }
      updates.entityMetadata = locRes.entityMetadata;
    } else {
      if (locRes.entityType !== nextEntityType) {
        updates.entityType = locRes.entityType;
      }
      updates.channel = locRes.channelId;
    }

    nextEntityType = locRes.entityType;
    nextChannel = locRes.channel || null;
    summaryLines.push(
      'Lieu (' + getEventEntityTypeLabel(locRes.entityType) + ') : ' + locRes.displayLocation
    );
  }

  const nowMs = Date.now();
  const rawStart = extractEventStartArg(args);
  if (rawStart !== undefined && rawStart !== null && String(rawStart).trim() !== '') {
    if (event.status === GuildScheduledEventStatus.Active) {
      return {
        ok: false,
        error: 'Impossible de modifier la date de debut d un evenement deja en cours.',
      };
    }
    const parsedStart = parseEventDateTime(rawStart);
    if (!parsedStart.ok) return parsedStart;
    if (parsedStart.timestampMs <= nowMs) {
      return { ok: false, error: 'La nouvelle date et heure de debut doit etre dans le futur.' };
    }
    if (parsedStart.timestampMs - nowMs > MAX_FUTURE_HORIZON_MS) {
      return {
        ok: false,
        error: 'La date de debut ne peut pas depasser 5 ans dans le futur.',
      };
    }
    updates.scheduledStartTime = parsedStart.date;
    summaryLines.push('Debut : ' + formatEventDateDisplay(parsedStart.date));
  }

  const currentStartMs = getEventStartMs(event);
  const effectiveStart =
    updates.scheduledStartTime || (currentStartMs !== null ? new Date(currentStartMs) : null);

  const rawEnd = extractEventEndArg(args);
  if (rawEnd !== undefined) {
    if (rawEnd === null || String(rawEnd).trim() === '') {
      if (nextEntityType === GuildScheduledEventEntityType.External) {
        return {
          ok: false,
          error: 'Impossible de retirer la date de fin sur un evenement en lieu externe.',
        };
      }
      updates.scheduledEndTime = null;
      summaryLines.push('Fin : (retiree)');
    } else {
      const parsedEnd = parseEventDateTime(rawEnd, { referenceStart: effectiveStart });
      if (!parsedEnd.ok) return parsedEnd;
      if (parsedEnd.timestampMs - nowMs > MAX_FUTURE_HORIZON_MS) {
        return {
          ok: false,
          error: 'La date de fin ne peut pas depasser 5 ans dans le futur.',
        };
      }
      updates.scheduledEndTime = parsedEnd.date;
      summaryLines.push('Fin : ' + formatEventDateDisplay(parsedEnd.date));
    }
  }

  const currentEndMs = getEventEndMs(event);
  const effectiveEnd =
    updates.scheduledEndTime === null
      ? null
      : updates.scheduledEndTime || (currentEndMs !== null ? new Date(currentEndMs) : null);

  if (nextEntityType === GuildScheduledEventEntityType.External && !effectiveEnd) {
    return {
      ok: false,
      error:
        'Une date et heure de fin ("end_time") est obligatoire pour un evenement en lieu externe.',
    };
  }

  if (
    effectiveStart &&
    effectiveEnd &&
    effectiveEnd.getTime() <= effectiveStart.getTime()
  ) {
    return {
      ok: false,
      error: 'La date et heure de fin doit etre posterieure a la date de debut.',
    };
  }

  if (Object.keys(updates).length === 0) {
    return { ok: false, error: 'Aucune modification demandee pour cet evenement.' };
  }

  const currentChannel =
    event.channel ||
    (event.channelId && guild?.channels?.cache?.get?.(event.channelId)) ||
    null;

  const auth = authorizeAction({
    toolName: 'modify_event',
    args: { ...args, event: event.id },
    userText,
    mode,
    guild,
    member,
    requiredPermission: 'ManageEvents',
    targetChannel: nextChannel || currentChannel || null,
    title: 'Modifier l evenement "' + event.name + '"',
    summaryLines,
  });
  if (!auth.ok) return auth;

  const prevSnapshot = serializeEventSnapshot(event, guild);

  if (typeof guild.scheduledEvents.edit === 'function') {
    await guild.scheduledEvents.edit(event.id, {
      ...updates,
      reason: 'Modification via CIVIS',
    });
  } else {
    await event.edit({
      ...updates,
      reason: 'Modification via CIVIS',
    });
  }

  return {
    ok: true,
    undo: {
      kind: 'restore_event',
      eventId: event.id,
      prevState: prevSnapshot,
      label: `Restaurer l evenement "${prevSnapshot.name}"`,
    },
    result:
      'Evenement "' +
      (updates.name || event.name) +
      '" modifie avec succes.\nModifications : ' +
      summaryLines.join(', '),
  };
}

async function deleteEventTool(args, guild, member, { mode, userText, confirmed = false }) {
  const rawRef = extractEventRefArg(args, { allowTitleFallback: true });
  if (!String(rawRef || '').trim()) {
    return {
      ok: false,
      error: 'Il manque l ID ou le titre de l evenement a supprimer ("event").',
    };
  }

  if (
    !guild?.scheduledEvents ||
    (typeof guild.scheduledEvents.fetch !== 'function' && !guild.scheduledEvents.cache)
  ) {
    return {
      ok: false,
      error: 'Suppression d evenements planifies indisponible sur ce client Discord.',
    };
  }

  const events = await fetchGuildEvents(guild);
  const match = findGuildEvent(events, rawRef, { guild, member, canMemberViewChannel });
  if (match.ambiguous) {
    return {
      ok: false,
      error: `Plusieurs evenements correspondent a "${rawRef}". Utilise son ID exact.`,
    };
  }
  if (!match.found) {
    return { ok: false, error: `Evenement introuvable : "${rawRef}".` };
  }

  const event = match.found;
  if (typeof guild.scheduledEvents.delete !== 'function' && typeof event.delete !== 'function') {
    return {
      ok: false,
      error: 'Suppression d evenements planifies indisponible sur ce client Discord.',
    };
  }

  const eventChannel =
    event.channel ||
    (event.channelId && guild?.channels?.cache?.get?.(event.channelId)) ||
    null;

  const botCheck = checkBotPermissions({
    guild,
    requiredPermission: 'ManageEvents',
    targetChannel: eventChannel,
  });
  if (!botCheck.ok) {
    return { ok: false, error: botCheck.error };
  }

  const memberCheck = checkMemberAuthorization({
    guild,
    member,
    requiredPermission: 'ManageEvents',
    targetChannel: eventChannel,
  });

  const startMs = getEventStartMs(event);
  const endMs = getEventEndMs(event);
  const summaryLines = [
    'Evenement : "' + event.name + '" (' + event.id + ')',
    'Lieu (' +
      getEventEntityTypeLabel(event.entityType ?? event.entity_type) +
      ') : ' +
      formatEventLocationDisplay(event, guild),
    'Debut : ' + formatEventDateDisplay(startMs),
    ...(endMs !== null ? ['Fin : ' + formatEventDateDisplay(endMs)] : []),
    'Statut : ' + getEventStatusLabel(event.status),
  ];

  if (!memberCheck.authorized) {
    if (confirmed) {
      return { ok: false, error: memberCheck.reason };
    }
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'permission_delete',
        toolName: 'delete_event',
        args: { ...args, event: event.id },
        userText,
        mode,
        title: 'Supprimer l evenement "' + event.name + '"',
        summaryLines: [
          ...summaryLines,
          'Sans validation par un membre autorise, la demande expirera sans supprimer l evenement.',
        ],
        requiredPermission: 'ManageEvents',
        requiredPermissionLabel: getPermissionLabel('ManageEvents'),
        targetChannelId: eventChannel?.id || null,
        targetRoleId: null,
        targetEventId: event.id,
        requestedPermFlags: [],
        reason: memberCheck.reason,
        onTimeoutAction: 'ignore',
      },
    };
  }

  if (!confirmed) {
    return {
      ok: false,
      needsApproval: true,
      approval: {
        kind: 'confirm_delete',
        toolName: 'delete_event',
        args: { ...args, event: event.id },
        userText,
        mode,
        title: 'Supprimer l evenement "' + event.name + '"',
        summaryLines: [
          ...summaryLines,
          'Sans confirmation dans 30s, la demande expirera sans supprimer l evenement.',
        ],
        requiredPermission: 'ManageEvents',
        requiredPermissionLabel: getPermissionLabel('ManageEvents'),
        targetChannelId: eventChannel?.id || null,
        targetRoleId: null,
        targetEventId: event.id,
        requestedPermFlags: [],
        reason: 'Confirmation obligatoire avant suppression definitive.',
        timeoutMs: DELETE_CONFIRM_TIMEOUT_MS,
        onTimeoutAction: 'ignore',
      },
    };
  }

  const deletedSnapshot = serializeEventSnapshot(event, guild);
  if (typeof guild.scheduledEvents.delete === 'function') {
    await guild.scheduledEvents.delete(event.id);
  } else {
    await event.delete('Suppression confirmee via CIVIS');
  }

  return {
    ok: true,
    deletedEventId: event.id,
    undo: {
      kind: 'recreate_event',
      snapshot: deletedSnapshot,
      label: `Recreer l evenement supprime "${event.name}"`,
    },
    result: `Evenement "${event.name}" supprime avec succes.`,
  };
}

function cleanAutoModPayloadReferences(guild, payload) {
  if (!payload || typeof payload !== 'object') return {};
  const next = { ...payload };
  if (Array.isArray(next.exemptRoles) && guild?.roles?.cache) {
    next.exemptRoles = next.exemptRoles.filter((id) => guild.roles.cache.has(id));
  }
  if (Array.isArray(next.exemptChannels) && guild?.channels?.cache) {
    next.exemptChannels = next.exemptChannels.filter((id) => guild.channels.cache.has(id));
  }
  if (Array.isArray(next.actions) && guild?.channels?.cache) {
    const filteredActions = next.actions.filter((a) => {
      if (a.type === AutoModerationActionType.SendAlertMessage && a.metadata?.channel) {
        return guild.channels.cache.has(a.metadata.channel);
      }
      return true;
    });
    if (filteredActions.length > 0) {
      next.actions = filteredActions;
    }
  }
  return next;
}

function safePermFlags(val) {
  if (!val) return [];
  try {
    return new PermissionsBitField(val).toArray();
  } catch {
    return [];
  }
}

function extractOverwritesAuthParams(guild, overwrites, currentOverwritesCache = null) {
  const roleMap = new Map();
  const flagSet = new Set();

  const collectFrom = (list) => {
    if (!list) return;
    const iterable =
      Array.isArray(list)
        ? list
        : typeof list.values === 'function'
          ? list.values()
          : [];
    for (const ow of iterable) {
      if (!ow) continue;
      const targetId = ow.id ? String(ow.id) : null;
      if (targetId && targetId !== guild?.id) {
        const role = guild?.roles?.cache?.get?.(targetId);
        if (role) {
          roleMap.set(role.id, role);
        }
      }
      for (const f of safePermFlags(ow.allow)) flagSet.add(f);
      for (const f of safePermFlags(ow.deny)) flagSet.add(f);
    }
  };

  collectFrom(overwrites);
  collectFrom(currentOverwritesCache);

  return {
    targetRoles: [...roleMap.values()],
    requestedPermFlags: [...flagSet],
  };
}

async function executeUndoAction(guild, undo, { member = null } = {}) {
  if (!guild || !undo || !undo.kind) {
    return { ok: false, error: 'Action de retour en arriere invalide.' };
  }

  const checkUndoAuth = ({
    requiredPermission,
    requiredPermissions,
    targetChannel,
    targetRole,
    targetRoles,
    requestedPermFlags,
    allowManagedRoles = false,
  }) => {
    const botCheck = checkBotPermissions({
      guild,
      requiredPermission,
      requiredPermissions,
      targetChannel,
      targetRole,
      targetRoles,
      requestedPermFlags,
      allowManagedRoles,
    });
    if (!botCheck.ok) {
      return { ok: false, error: botCheck.error };
    }
    if (member) {
      const memberCheck = checkMemberAuthorization({
        guild,
        member,
        requiredPermission,
        requiredPermissions,
        targetChannel,
        targetRole,
        targetRoles,
        requestedPermFlags,
      });
      if (!memberCheck.authorized) {
        return { ok: false, error: memberCheck.reason };
      }
    }
    return { ok: true };
  };

  try {
    switch (undo.kind) {
      case 'delete_channel': {
        const ch = guild.channels?.cache?.get?.(undo.channelId);
        if (!ch) return { ok: true, result: 'Salon deja supprime.' };
        const prot = antiNuke.checkProtectedChannel(ch, guild, { actionLogs, member });
        if (prot.protected) {
          return { ok: false, error: '🛡️ ' + prot.reason };
        }
        const auth = checkUndoAuth({
          requiredPermission: 'ManageChannels',
          targetChannel: ch,
        });
        if (!auth.ok) return auth;
        await ch.delete('Retour en arriere CIVIS');
        return { ok: true, result: undo.label || 'Salon cree supprime.' };
      }
      case 'delete_role': {
        const r = guild.roles?.cache?.get?.(undo.roleId);
        if (!r) return { ok: true, result: 'Role deja supprime.' };
        const auth = checkUndoAuth({
          requiredPermission: 'ManageRoles',
          targetRole: r,
        });
        if (!auth.ok) return auth;
        await r.delete('Retour en arriere CIVIS');
        return { ok: true, result: undo.label || 'Role cree supprime.' };
      }
      case 'restore_channel': {
        const ch = guild.channels?.cache?.get?.(undo.channelId);
        if (!ch) return { ok: false, error: 'Salon introuvable pour restauration.' };
        const prot = antiNuke.checkProtectedChannel(ch, guild, { actionLogs, member });
        if (prot.protected) {
          return { ok: false, error: '🛡️ ' + prot.reason };
        }
        const hasOverwrites = Boolean(undo.prevState?.permissionOverwrites);
        const owAuth = hasOverwrites
          ? extractOverwritesAuthParams(
              guild,
              undo.prevState.permissionOverwrites,
              ch.permissionOverwrites?.cache
            )
          : { targetRoles: [], requestedPermFlags: [] };
        const auth = checkUndoAuth({
          requiredPermissions: hasOverwrites
            ? ['ManageChannels', 'ManageRoles']
            : ['ManageChannels'],
          targetChannel: ch,
          targetRoles: owAuth.targetRoles,
          requestedPermFlags: owAuth.requestedPermFlags,
          allowManagedRoles: true,
        });
        if (!auth.ok) return auth;
        await ch.edit(undo.prevState || {});
        return { ok: true, result: undo.label || 'Salon restaure.' };
      }
      case 'restore_role': {
        const r = guild.roles?.cache?.get?.(undo.roleId);
        if (!r) return { ok: false, error: 'Role introuvable pour restauration.' };
        let requestedPermFlags = [];
        if (undo.prevState?.permissions !== undefined) {
          const prevBits = new PermissionsBitField(undo.prevState.permissions);
          const prevArr = prevBits.toArray();
          const curBits = r.permissions ? new PermissionsBitField(r.permissions) : new PermissionsBitField(0n);
          const curArr = curBits.toArray();
          requestedPermFlags = [
            ...new Set([
              ...prevArr.filter((f) => !curBits.has(PermissionsBitField.Flags[f])),
              ...curArr.filter((f) => !prevBits.has(PermissionsBitField.Flags[f])),
            ]),
          ];
        }
        const auth = checkUndoAuth({
          requiredPermission: 'ManageRoles',
          targetRole: r,
          requestedPermFlags,
        });
        if (!auth.ok) return auth;
        await r.edit(undo.prevState || {});
        return { ok: true, result: undo.label || 'Role restaure.' };
      }
      case 'recreate_channel': {
        const snap = undo.snapshot || {};
        const parentCh =
          snap.parent && guild.channels?.cache?.get?.(snap.parent)
            ? guild.channels.cache.get(snap.parent)
            : null;
        const hasOverwrites =
          Array.isArray(snap.permissionOverwrites) && snap.permissionOverwrites.length > 0;
        const owAuth = hasOverwrites
          ? extractOverwritesAuthParams(guild, snap.permissionOverwrites)
          : { targetRoles: [], requestedPermFlags: [] };
        const auth = checkUndoAuth({
          requiredPermissions: hasOverwrites
            ? ['ManageChannels', 'ManageRoles']
            : ['ManageChannels'],
          targetChannel: parentCh,
          targetRoles: owAuth.targetRoles,
          requestedPermFlags: owAuth.requestedPermFlags,
          allowManagedRoles: true,
        });
        if (!auth.ok) return auth;
        const createOpts = {
          name: snap.name || 'salon-restaure',
          type: snap.type ?? ChannelType.GuildText,
        };
        if (parentCh) {
          createOpts.parent = snap.parent;
        }
        if (snap.topic !== undefined) createOpts.topic = snap.topic;
        if (snap.nsfw !== undefined) createOpts.nsfw = snap.nsfw;
        if (snap.rateLimitPerUser !== undefined) createOpts.rateLimitPerUser = snap.rateLimitPerUser;
        if (hasOverwrites) {
          createOpts.permissionOverwrites = snap.permissionOverwrites;
        }
        await guild.channels.create(createOpts);
        return { ok: true, result: undo.label || 'Salon recree.' };
      }
      case 'recreate_role': {
        const snap = undo.snapshot || {};
        const requestedPermFlags = snap.permissions
          ? new PermissionsBitField(snap.permissions).toArray()
          : [];
        const auth = checkUndoAuth({
          requiredPermission: 'ManageRoles',
          requestedPermFlags,
        });
        if (!auth.ok) return auth;
        const createOpts = {
          name: snap.name || 'role-restaure',
          hoist: Boolean(snap.hoist),
          mentionable: Boolean(snap.mentionable),
          permissions: snap.permissions ?? 0n,
        };
        if (snap.colors) createOpts.colors = snap.colors;
        await guild.roles.create(createOpts);
        return { ok: true, result: undo.label || 'Role recree.' };
      }
      case 'restore_overwrites': {
        const entries = Array.isArray(undo.entries) ? undo.entries : [];
        const validatedEntries = [];
        for (const item of entries) {
          const ch = guild.channels?.cache?.get?.(item.channelId);
          if (!ch?.permissionOverwrites) continue;
          const prot = antiNuke.checkProtectedChannel(ch, guild, { actionLogs, member });
          if (prot.protected) {
            return { ok: false, error: '🛡️ ' + prot.reason };
          }
          const targetRole =
            item.targetRoleId && item.targetRoleId !== guild.id
              ? guild.roles?.cache?.get?.(item.targetRoleId) || null
              : null;
          const currentOw = ch.permissionOverwrites?.cache?.get?.(item.targetRoleId);
          const flagsSet = new Set([
            ...new PermissionsBitField(item.allow || 0n).toArray(),
            ...new PermissionsBitField(item.deny || 0n).toArray(),
            ...(currentOw?.allow ? new PermissionsBitField(currentOw.allow).toArray() : []),
            ...(currentOw?.deny ? new PermissionsBitField(currentOw.deny).toArray() : []),
          ]);
          const auth = checkUndoAuth({
            requiredPermissions: ['ManageChannels', 'ManageRoles'],
            targetChannel: ch,
            targetRole,
            requestedPermFlags: [...flagsSet],
            allowManagedRoles: true,
          });
          if (!auth.ok) return auth;
          validatedEntries.push({ ch, item });
        }
        for (const { ch, item } of validatedEntries) {
          if (!item.existed && typeof ch.permissionOverwrites.delete === 'function') {
            await ch.permissionOverwrites.delete(item.targetRoleId);
          } else if (typeof ch.permissionOverwrites.create === 'function' || typeof ch.permissionOverwrites.edit === 'function') {
            const allowFlags = new PermissionsBitField(item.allow || 0n).toArray();
            const denyFlags = new PermissionsBitField(item.deny || 0n).toArray();
            const obj = {};
            for (const f of allowFlags) obj[f] = true;
            for (const f of denyFlags) obj[f] = false;
            if (typeof ch.permissionOverwrites.delete === 'function' && allowFlags.length === 0 && denyFlags.length === 0) {
              await ch.permissionOverwrites.delete(item.targetRoleId);
            } else if (typeof ch.permissionOverwrites.edit === 'function') {
              await ch.permissionOverwrites.edit(item.targetRoleId, obj);
            }
          }
        }
        return { ok: true, result: undo.label || 'Permissions restaurees.' };
      }
      case 'restore_onboarding': {
        const snap = undo.prevState;
        if (!snap || typeof guild.editOnboarding !== 'function') {
          return { ok: false, error: 'Snapshot Onboarding invalide pour restauration.' };
        }
        const roleSet = new Map();
        for (const p of snap.prompts || []) {
          for (const o of p.options || []) {
            for (const rId of o.roles || []) {
              const r = guild.roles?.cache?.get?.(rId);
              if (r) roleSet.set(r.id, r);
            }
          }
        }
        const targetRoles = [...roleSet.values()];
        const auth = checkUndoAuth({
          requiredPermissions: ['ManageGuild', 'ManageRoles'],
          targetRoles,
        });
        if (!auth.ok) return auth;
        if (targetRoles.length > 0) {
          const safeCheck = validateSelfAssignableRoles(guild, targetRoles, member);
          if (!safeCheck.ok) {
            return { ok: false, securityAlert: Boolean(safeCheck.securityAlert), error: safeCheck.error };
          }
        }

        const cleanDefaultChannels = (snap.defaultChannels || []).filter((id) =>
          guild.channels?.cache?.has?.(id)
        );
        const cleanPrompts = [];
        for (const p of snap.prompts || []) {
          const cleanOptions = [];
          for (const o of p.options || []) {
            const chans = (o.channels || []).filter((id) => guild.channels?.cache?.has?.(id));
            const roles = (o.roles || []).filter((id) => guild.roles?.cache?.has?.(id));
            if (chans.length > 0 || roles.length > 0) {
              cleanOptions.push({ ...o, channels: chans, roles });
            }
          }
          if (cleanOptions.length > 0) {
            cleanPrompts.push({ ...p, options: cleanOptions });
          }
        }

        await guild.editOnboarding({
          enabled: Boolean(snap.enabled),
          mode: snap.mode ?? GuildOnboardingMode.OnboardingDefault,
          defaultChannels: cleanDefaultChannels,
          prompts: cleanPrompts,
          reason: 'Retour en arriere CIVIS',
        });
        return { ok: true, result: undo.label || 'Onboarding restaure.' };
      }
      case 'restore_welcome_screen': {
        const snap = undo.prevState;
        if (!snap || typeof guild.editWelcomeScreen !== 'function') {
          return { ok: false, error: 'Snapshot Ecran de bienvenue invalide pour restauration.' };
        }
        const auth = checkUndoAuth({
          requiredPermission: 'ManageGuild',
        });
        if (!auth.ok) return auth;

        const cleanChannels = (snap.welcomeChannels || []).filter((wc) =>
          guild.channels?.cache?.has?.(wc.channel)
        );
        await guild.editWelcomeScreen({
          enabled: Boolean(snap.enabled),
          description: snap.description ?? null,
          welcomeChannels: cleanChannels,
        });
        return { ok: true, result: undo.label || 'Ecran de bienvenue restaure.' };
      }
      case 'delete_automod_rule': {
        if (!guild?.autoModerationRules?.delete) {
          return { ok: false, error: 'Gestion AutoMod indisponible sur ce client Discord.' };
        }
        const auth = checkUndoAuth({ requiredPermission: 'ManageGuild' });
        if (!auth.ok) return auth;
        if (undo.ruleId) {
          try {
            await guild.autoModerationRules.delete(undo.ruleId, 'Retour en arriere CIVIS');
          } catch (err) {
            if (err?.status !== 404 && err?.code !== 10066 && err?.rawError?.code !== 10066) {
              throw err;
            }
          }
        }
        if (undo.restoredArchivedSnapshot && typeof guild.autoModerationRules.create === 'function') {
          const { id: _ignoredId, ...snap } = undo.restoredArchivedSnapshot;
          const cleanSnap = cleanAutoModPayloadReferences(guild, snap);
          await guild.autoModerationRules.create({
            ...cleanSnap,
            reason: 'Retour en arriere CIVIS (restauration archive)',
          });
        }
        return { ok: true, result: undo.label || 'Regle AutoMod creee supprimee.' };
      }
      case 'restore_automod_rule': {
        if (!guild?.autoModerationRules?.edit) {
          return { ok: false, error: 'Gestion AutoMod indisponible sur ce client Discord.' };
        }
        const auth = checkUndoAuth({ requiredPermission: 'ManageGuild' });
        if (!auth.ok) return auth;
        const { id: _ignoredId, triggerType: _ignoredTt, ...prevPayload } = undo.prevState || {};
        const cleanPrev = cleanAutoModPayloadReferences(guild, prevPayload);
        await guild.autoModerationRules.edit(undo.ruleId, {
          ...cleanPrev,
          reason: 'Retour en arriere CIVIS',
        });
        return { ok: true, result: undo.label || 'Regle AutoMod restauree.' };
      }
      case 'recreate_automod_rule': {
        if (!guild?.autoModerationRules?.create) {
          return { ok: false, error: 'Gestion AutoMod indisponible sur ce client Discord.' };
        }
        const auth = checkUndoAuth({ requiredPermission: 'ManageGuild' });
        if (!auth.ok) return auth;
        const { id: _ignoredId, ...snap } = undo.snapshot || {};
        const cleanSnap = cleanAutoModPayloadReferences(guild, snap);
        await guild.autoModerationRules.create({
          ...cleanSnap,
          reason: 'Retour en arriere CIVIS',
        });
        return { ok: true, result: undo.label || 'Regle AutoMod recreee.' };
      }
      case 'delete_event': {
        if (!guild?.scheduledEvents?.delete) {
          return { ok: false, error: 'Gestion des evenements indisponible sur ce client Discord.' };
        }
        const auth = checkUndoAuth({ requiredPermission: 'ManageEvents' });
        if (!auth.ok) return auth;
        if (undo.eventId) {
          try {
            await guild.scheduledEvents.delete(undo.eventId);
          } catch (err) {
            if (err?.status !== 404 && err?.code !== 10070 && err?.rawError?.code !== 10070) {
              throw err;
            }
          }
        }
        return { ok: true, result: undo.label || 'Evenement cree supprime.' };
      }
      case 'restore_event': {
        if (!guild?.scheduledEvents?.edit) {
          return { ok: false, error: 'Gestion des evenements indisponible sur ce client Discord.' };
        }
        const prev = undo.prevState || {};
        const prevChannel = prev.channelId ? guild.channels?.cache?.get?.(prev.channelId) || null : null;
        if (
          prev.entityType !== GuildScheduledEventEntityType.External &&
          prev.channelId &&
          !prevChannel
        ) {
          return {
            ok: false,
            error: 'Impossible de restaurer l evenement car le salon associe n existe plus.',
          };
        }
        const auth = checkUndoAuth({
          requiredPermission: 'ManageEvents',
          targetChannel: prevChannel,
        });
        if (!auth.ok) return auth;

        const restorePayload = {
          name: prev.name,
          description: prev.description ?? null,
          entityType: prev.entityType,
          reason: 'Retour en arriere CIVIS',
        };
        if (prev.entityType === GuildScheduledEventEntityType.External) {
          restorePayload.channel = null;
          restorePayload.entityMetadata = prev.entityMetadata || { location: 'Externe' };
        } else if (prev.channelId) {
          restorePayload.channel = prev.channelId;
        }
        if (
          typeof prev.scheduledStartTimestamp === 'number' &&
          prev.scheduledStartTimestamp > Date.now()
        ) {
          restorePayload.scheduledStartTime = new Date(prev.scheduledStartTimestamp);
        }
        if (prev.scheduledEndTimestamp !== undefined) {
          restorePayload.scheduledEndTime = prev.scheduledEndTimestamp
            ? new Date(prev.scheduledEndTimestamp)
            : null;
        }

        await guild.scheduledEvents.edit(undo.eventId, restorePayload);
        return { ok: true, result: undo.label || 'Evenement restaure.' };
      }
      case 'recreate_event': {
        if (!guild?.scheduledEvents?.create) {
          return { ok: false, error: 'Gestion des evenements indisponible sur ce client Discord.' };
        }
        const snap = undo.snapshot || {};
        if (!snap.scheduledStartTimestamp || snap.scheduledStartTimestamp <= Date.now()) {
          return {
            ok: false,
            error:
              'Impossible de recreer l evenement "' +
              (snap.name || '?') +
              '" car sa date de debut est deja passee.',
          };
        }
        const ch = snap.channelId ? guild.channels?.cache?.get?.(snap.channelId) || null : null;
        if (snap.entityType !== GuildScheduledEventEntityType.External && !ch) {
          return {
            ok: false,
            error: 'Impossible de recreer l evenement car le salon associe n existe plus.',
          };
        }
        const auth = checkUndoAuth({
          requiredPermission: 'ManageEvents',
          targetChannel: ch,
        });
        if (!auth.ok) return auth;

        const createPayload = {
          name: snap.name || 'Evenement restaure',
          privacyLevel: snap.privacyLevel ?? GuildScheduledEventPrivacyLevel.GuildOnly,
          entityType: snap.entityType ?? GuildScheduledEventEntityType.External,
          scheduledStartTime: new Date(snap.scheduledStartTimestamp),
          reason: 'Retour en arriere CIVIS',
        };
        if (snap.scheduledEndTimestamp) {
          createPayload.scheduledEndTime = new Date(snap.scheduledEndTimestamp);
        }
        if (snap.description) createPayload.description = snap.description;
        if (createPayload.entityType === GuildScheduledEventEntityType.External) {
          createPayload.entityMetadata = snap.entityMetadata || { location: 'Externe' };
        } else {
          createPayload.channel = snap.channelId;
        }
        await guild.scheduledEvents.create(createPayload);
        return { ok: true, result: undo.label || 'Evenement recree.' };
      }
      default:
        return { ok: false, error: 'Type de retour en arriere inconnu : ' + undo.kind };
    }
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

module.exports = {
  executeTool,
  executeUndoAction,
  archiveChannel,
  archiveRole,
  archiveAutoModRule,
  canMemberViewChannel,
  isChannelPubliclyVisible,
  findRoleByName,
  findManagedChannelByName,
  findCategoryByName,
  searchAppDirectory,
  resolveAppDirectoryCategoryId,
  DELETE_CONFIRM_TIMEOUT_MS,
};
