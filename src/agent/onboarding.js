const {
  ChannelFlags,
  ChannelFlagsBitField,
  ChannelType,
  GuildFeature,
  GuildOnboardingMode,
  GuildOnboardingPromptType,
  PermissionsBitField,
} = require('discord.js');
const { normalizeKey, extractSnowflakeId } = require('./channel-types');
const { isGuildOwner } = require('./permissions');

const MAX_PROMPT_TITLE_LEN = 100;
const MAX_OPTION_TITLE_LEN = 50;
const MAX_OPTION_DESC_LEN = 100;
const MAX_WELCOME_DESC_LEN = 140;
const MAX_WELCOME_CHANNEL_DESC_LEN = 50;
const MAX_WELCOME_CHANNELS = 5;
const MIN_ONBOARDING_DEFAULT_CHANNELS = 7;
const MIN_ONBOARDING_WRITABLE_CHANNELS = 5;

const CRITICAL_SELF_ASSIGN_PERMS = [
  'Administrator',
  'ManageGuild',
  'ManageRoles',
  'ManageChannels',
  'KickMembers',
  'BanMembers',
  'ModerateMembers',
  'ManageWebhooks',
];

const ELEVATED_SELF_ASSIGN_PERMS = [
  'ManageMessages',
  'MentionEveryone',
  'ManageThreads',
  'ManageEvents',
  'ManageGuildExpressions',
  'ViewAuditLog',
];

const WELCOME_SUPPORTED_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildMedia,
]);

const ONBOARDING_SUPPORTED_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
  ChannelType.GuildMedia,
]);

function toIterableArray(collectionOrArray) {
  if (!collectionOrArray) return [];
  if (Array.isArray(collectionOrArray)) return collectionOrArray;
  if (typeof collectionOrArray.values === 'function') {
    return Array.from(collectionOrArray.values());
  }
  return [];
}

function extractIdList(collectionOrArray) {
  if (!collectionOrArray) return [];
  const seen = new Set();
  const result = [];

  const pushId = (val) => {
    const id = typeof val === 'string' ? val : val?.id || val?.channelId || val?.roleId;
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(String(id));
    }
  };

  if (Array.isArray(collectionOrArray)) {
    for (const item of collectionOrArray) pushId(item);
    return result;
  }

  if (typeof collectionOrArray.entries === 'function') {
    for (const [key, val] of collectionOrArray.entries()) {
      pushId(val?.id || key);
    }
    return result;
  }

  for (const item of toIterableArray(collectionOrArray)) {
    pushId(item);
  }
  return result;
}

function isCommunityGuild(guild) {
  const features = Array.isArray(guild?.features) ? guild.features : [];
  return features.includes(GuildFeature.Community) || features.includes('COMMUNITY');
}

function isResourceChannel(channel) {
  const flags = channel?.flags;
  if (flags === undefined || flags === null) return false;
  if (typeof flags.has === 'function') {
    return flags.has(ChannelFlags.IsGuildResourceChannel);
  }
  try {
    return new ChannelFlagsBitField(flags).has(ChannelFlags.IsGuildResourceChannel);
  } catch {
    return false;
  }
}

function resolvePromptType(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return {
      ok: true,
      type: GuildOnboardingPromptType.MultipleChoice,
      label: getPromptTypeLabel(GuildOnboardingPromptType.MultipleChoice),
    };
  }
  if (raw === 0 || raw === GuildOnboardingPromptType.MultipleChoice) {
    return {
      ok: true,
      type: GuildOnboardingPromptType.MultipleChoice,
      label: getPromptTypeLabel(GuildOnboardingPromptType.MultipleChoice),
    };
  }
  if (raw === 1 || raw === GuildOnboardingPromptType.Dropdown) {
    return {
      ok: true,
      type: GuildOnboardingPromptType.Dropdown,
      label: getPromptTypeLabel(GuildOnboardingPromptType.Dropdown),
    };
  }
  const norm = normalizeKey(raw).replace(/\s+/g, '_');
  if (
    ['0', 'multiple_choice', 'multiplechoice', 'choix_multiple', 'choix-multiple', 'choix'].includes(
      norm
    )
  ) {
    return {
      ok: true,
      type: GuildOnboardingPromptType.MultipleChoice,
      label: getPromptTypeLabel(GuildOnboardingPromptType.MultipleChoice),
    };
  }
  if (
    ['1', 'dropdown', 'liste', 'liste_deroulante', 'liste-deroulante', 'menu', 'select'].includes(
      norm
    )
  ) {
    return {
      ok: true,
      type: GuildOnboardingPromptType.Dropdown,
      label: getPromptTypeLabel(GuildOnboardingPromptType.Dropdown),
    };
  }
  return {
    ok: false,
    error:
      'Type de question Onboarding invalide : "' +
      raw +
      '". Utilise "multiple_choice" (choix multiple) ou "dropdown" (liste deroulante).',
  };
}

function getPromptTypeLabel(type) {
  return type === GuildOnboardingPromptType.Dropdown ? 'Liste deroulante' : 'Choix multiple';
}

function resolveOnboardingMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: false, error: 'Mode Onboarding manquant.' };
  }
  if (raw === 0 || raw === GuildOnboardingMode.OnboardingDefault) {
    return {
      ok: true,
      mode: GuildOnboardingMode.OnboardingDefault,
      label: getOnboardingModeLabel(GuildOnboardingMode.OnboardingDefault),
    };
  }
  if (raw === 1 || raw === GuildOnboardingMode.OnboardingAdvanced) {
    return {
      ok: true,
      mode: GuildOnboardingMode.OnboardingAdvanced,
      label: getOnboardingModeLabel(GuildOnboardingMode.OnboardingAdvanced),
    };
  }
  const norm = normalizeKey(raw).replace(/\s+/g, '_');
  if (['0', 'default', 'defaut', 'onboarding_default', 'onboardingdefault'].includes(norm)) {
    return {
      ok: true,
      mode: GuildOnboardingMode.OnboardingDefault,
      label: getOnboardingModeLabel(GuildOnboardingMode.OnboardingDefault),
    };
  }
  if (['1', 'advanced', 'avance', 'avancee', 'onboarding_advanced', 'onboardingadvanced'].includes(norm)) {
    return {
      ok: true,
      mode: GuildOnboardingMode.OnboardingAdvanced,
      label: getOnboardingModeLabel(GuildOnboardingMode.OnboardingAdvanced),
    };
  }
  return {
    ok: false,
    error:
      'Mode Onboarding invalide : "' +
      raw +
      '". Utilise "default" (salons par defaut seuls) ou "advanced" (salons + questions).',
  };
}

function getOnboardingModeLabel(mode) {
  return mode === GuildOnboardingMode.OnboardingAdvanced
    ? 'Avance (salons par defaut + questions)'
    : 'Defaut (salons par defaut seuls)';
}

function findCachedGuildEmoji(guild, { id = null, name = null } = {}) {
  const cache = guild?.emojis?.cache;
  if (!cache) return null;
  if (id && typeof cache.get === 'function') {
    const byId = cache.get(id);
    if (byId) return byId;
  }
  if (name) {
    const lower = String(name).toLowerCase();
    for (const em of toIterableArray(cache)) {
      if (em?.name && em.name.toLowerCase() === lower) {
        return em;
      }
    }
  }
  return null;
}

function resolveGuildEmojiInput(guild, rawEmoji, { forWelcomeScreen = false } = {}) {
  if (rawEmoji === undefined || rawEmoji === null) {
    return { ok: true, emoji: null };
  }

  if (typeof rawEmoji === 'object') {
    const id = rawEmoji.id ? String(rawEmoji.id).trim() : null;
    const name = rawEmoji.name ? String(rawEmoji.name).trim() : null;
    const animated = rawEmoji.animated !== undefined ? Boolean(rawEmoji.animated) : undefined;
    if (!id && !name) {
      return { ok: true, emoji: null };
    }
    const cached = findCachedGuildEmoji(guild, { id, name });
    if (forWelcomeScreen) {
      if (cached) return { ok: true, emoji: cached };
      if (id) {
        const resolved = typeof guild?.emojis?.resolve === 'function' ? guild.emojis.resolve(id) : null;
        if (resolved) return { ok: true, emoji: resolved };
        return {
          ok: false,
          error:
            'L emoji personnalise "' +
            (name || id) +
            '" est introuvable sur ce serveur pour l Ecran de bienvenue.',
        };
      }
      return { ok: true, emoji: name };
    }
    if (cached) {
      return {
        ok: true,
        emoji: {
          id: cached.id,
          name: cached.name,
          animated: Boolean(cached.animated),
        },
      };
    }
    return {
      ok: true,
      emoji: {
        ...(id ? { id } : {}),
        ...(name ? { name } : {}),
        ...(animated !== undefined ? { animated } : {}),
      },
    };
  }

  const trimmed = String(rawEmoji).trim();
  if (!trimmed) {
    return { ok: true, emoji: null };
  }

  const customMatch = /^<(a?):([a-zA-Z0-9_]+):(\d{17,22})>$/.exec(trimmed);
  if (customMatch) {
    const animated = customMatch[1] === 'a';
    const name = customMatch[2];
    const id = customMatch[3];
    const cached = findCachedGuildEmoji(guild, { id, name });
    if (forWelcomeScreen) {
      if (cached) return { ok: true, emoji: cached };
      const resolved = typeof guild?.emojis?.resolve === 'function' ? guild.emojis.resolve(id) : null;
      if (resolved) return { ok: true, emoji: resolved };
      return {
        ok: false,
        error:
          'L emoji personnalise ' +
          trimmed +
          ' est introuvable sur ce serveur pour l Ecran de bienvenue.',
      };
    }
    return {
      ok: true,
      emoji: cached
        ? { id: cached.id, name: cached.name, animated: Boolean(cached.animated) }
        : { id, name, animated },
    };
  }

  if (/^\d{17,22}$/.test(trimmed)) {
    const cached = findCachedGuildEmoji(guild, { id: trimmed });
    if (forWelcomeScreen) {
      if (cached) return { ok: true, emoji: cached };
      const resolved =
        typeof guild?.emojis?.resolve === 'function' ? guild.emojis.resolve(trimmed) : null;
      if (resolved) return { ok: true, emoji: resolved };
      return {
        ok: false,
        error:
          'Aucun emoji personnalise trouve avec l ID "' +
          trimmed +
          '" sur ce serveur.',
      };
    }
    return {
      ok: true,
      emoji: cached
        ? { id: cached.id, name: cached.name, animated: Boolean(cached.animated) }
        : { id: trimmed },
    };
  }

  const shortNameMatch = /^:?([a-zA-Z0-9_]{2,32}):?$/.exec(trimmed);
  if (shortNameMatch) {
    const cached = findCachedGuildEmoji(guild, { name: shortNameMatch[1] });
    if (cached) {
      if (forWelcomeScreen) return { ok: true, emoji: cached };
      return {
        ok: true,
        emoji: { id: cached.id, name: cached.name, animated: Boolean(cached.animated) },
      };
    }
    return {
      ok: false,
      error:
        'Emoji personnalise ":' +
        shortNameMatch[1] +
        ':" introuvable sur ce serveur. Utilise un emoji Unicode (ex: 🎮) ou un emoji du serveur.',
    };
  }

  // Emoji Unicode
  if (forWelcomeScreen) {
    return { ok: true, emoji: trimmed };
  }
  return { ok: true, emoji: { name: trimmed } };
}

function formatEmojiDisplay(emojiLike) {
  if (!emojiLike) return '';
  if (typeof emojiLike === 'string') return emojiLike.trim();
  const id = emojiLike.id ? String(emojiLike.id) : null;
  const name = emojiLike.name ? String(emojiLike.name) : null;
  const animated = Boolean(emojiLike.animated);
  if (id && name) {
    return `<${animated ? 'a' : ''}:${name}:${id}>`;
  }
  if (id) return `<:emoji:${id}>`;
  return name || '';
}

const LEADING_EMOJI_RE =
  /^(?:<(a?):([a-zA-Z0-9_]+):(\d{17,22})>|:([a-zA-Z0-9_]{2,32}):|([\u{1F1E6}-\u{1F1FF}]{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*))(?:\s+|(?:\s*[|•·\-–—]\s+))?/u;

function stripLeadingEmojiFromTitle(rawTitle) {
  const original = String(rawTitle || '').trim();
  if (!original) return { title: '', extractedEmoji: null };
  const match = LEADING_EMOJI_RE.exec(original);
  if (!match) {
    return { title: original, extractedEmoji: null };
  }
  const remainder = original.slice(match[0].length).trim();
  if (!remainder) {
    // Le titre n'est compose que d'un emoji : on le conserve pour ne pas vider le titre
    return { title: original, extractedEmoji: null };
  }
  let extractedEmoji = null;
  if (match[3]) {
    extractedEmoji = `<${match[1] || ''}:${match[2]}:${match[3]}>`;
  } else if (match[4]) {
    extractedEmoji = `:${match[4]}:`;
  } else if (match[5]) {
    extractedEmoji = match[5];
  }
  return { title: remainder, extractedEmoji };
}

function extractRawOptionEmoji(option) {
  const raw =
    option?._emoji ||
    option?.emoji ||
    (option?.emoji_id || option?.emoji_name
      ? {
          id: option.emoji_id ?? null,
          name: option.emoji_name ?? null,
          animated: Boolean(option.emoji_animated),
        }
      : null);
  if (!raw || (!raw.id && !raw.name)) return null;
  return {
    ...(raw.id ? { id: String(raw.id) } : {}),
    ...(raw.name ? { name: String(raw.name) } : {}),
    ...(raw.animated !== undefined ? { animated: Boolean(raw.animated) } : {}),
  };
}

function serializeOnboardingSnapshot(onboarding) {
  if (!onboarding) {
    return {
      enabled: false,
      mode: GuildOnboardingMode.OnboardingDefault,
      defaultChannels: [],
      prompts: [],
    };
  }

  const defaultChannels = extractIdList(
    onboarding.defaultChannels ?? onboarding.default_channel_ids
  );

  const prompts = toIterableArray(onboarding.prompts).map((p) => ({
    ...(p.id ? { id: String(p.id) } : {}),
    title: String(p.title || ''),
    type:
      p.type === GuildOnboardingPromptType.Dropdown || p.type === 1
        ? GuildOnboardingPromptType.Dropdown
        : GuildOnboardingPromptType.MultipleChoice,
    singleSelect: Boolean(p.singleSelect ?? p.single_select),
    required: Boolean(p.required),
    inOnboarding: Boolean(p.inOnboarding ?? p.in_onboarding),
    options: toIterableArray(p.options).map((o) => ({
      ...(o.id ? { id: String(o.id) } : {}),
      title: String(o.title || ''),
      description: o.description !== undefined && o.description !== null ? String(o.description) : null,
      emoji: extractRawOptionEmoji(o),
      channels: extractIdList(o.channels ?? o.channel_ids),
      roles: extractIdList(o.roles ?? o.role_ids),
    })),
  }));

  return {
    enabled: Boolean(onboarding.enabled),
    mode:
      onboarding.mode === GuildOnboardingMode.OnboardingAdvanced || onboarding.mode === 1
        ? GuildOnboardingMode.OnboardingAdvanced
        : GuildOnboardingMode.OnboardingDefault,
    defaultChannels,
    prompts,
  };
}

function serializeWelcomeScreenSnapshot(welcomeScreen, guild = null) {
  if (!welcomeScreen) {
    return {
      enabled: false,
      description: null,
      welcomeChannels: [],
    };
  }

  const features = Array.isArray(guild?.features) ? guild.features : [];
  const enabled =
    typeof welcomeScreen.enabled === 'boolean'
      ? welcomeScreen.enabled
      : features.includes(GuildFeature.WelcomeScreenEnabled) ||
        features.includes('WELCOME_SCREEN_ENABLED');

  const rawChannels = toIterableArray(
    welcomeScreen.welcomeChannels ?? welcomeScreen.welcome_channels
  );

  const welcomeChannels = rawChannels.map((wc) => {
    const channelId = String(wc.channelId || wc.channel_id || wc.channel?.id || wc.channel || '');
    const rawEmoji =
      wc._emoji ||
      wc.emoji ||
      (wc.emoji_id || wc.emoji_name
        ? { id: wc.emoji_id ?? null, name: wc.emoji_name ?? null }
        : null);

    let emoji;
    if (rawEmoji && rawEmoji.id) {
      emoji =
        findCachedGuildEmoji(guild, { id: String(rawEmoji.id), name: rawEmoji.name }) ||
        (typeof guild?.emojis?.resolve === 'function'
          ? guild.emojis.resolve(String(rawEmoji.id))
          : null) ||
        (rawEmoji.name ? String(rawEmoji.name) : undefined);
    } else if (rawEmoji && rawEmoji.name) {
      emoji = String(rawEmoji.name);
    }

    return {
      channel: channelId,
      description: String(wc.description || ''),
      ...(emoji ? { emoji } : {}),
    };
  });

  return {
    enabled,
    description:
      welcomeScreen.description !== undefined && welcomeScreen.description !== null
        ? String(welcomeScreen.description)
        : null,
    welcomeChannels,
  };
}

function findByIdOrTitle(items, rawQuery, getTitle) {
  const clean = String(rawQuery || '').trim();
  if (!clean || !Array.isArray(items) || items.length === 0) {
    return { found: null, ambiguous: false };
  }

  const id = extractSnowflakeId(clean);
  if (id) {
    const byId = items.find((item) => String(item.id || '') === id) || null;
    return { found: byId, ambiguous: false };
  }

  const lower = clean.toLowerCase();
  const exactCase = items.find((item) => String(getTitle(item) || '').toLowerCase() === lower);
  if (exactCase) return { found: exactCase, ambiguous: false };

  const norm = normalizeKey(clean);
  const exactNorm = items.filter((item) => normalizeKey(getTitle(item)) === norm);
  if (exactNorm.length === 1) return { found: exactNorm[0], ambiguous: false };
  if (exactNorm.length > 1) return { found: null, ambiguous: true };

  const partial = items.filter((item) => normalizeKey(getTitle(item)).includes(norm));
  if (partial.length === 1) return { found: partial[0], ambiguous: false };
  if (partial.length > 1) return { found: null, ambiguous: true };

  return { found: null, ambiguous: false };
}

function findPromptInSnapshot(snapshot, query) {
  return findByIdOrTitle(snapshot?.prompts || [], query, (p) => p.title);
}

function findOptionInPrompt(prompt, query) {
  return findByIdOrTitle(prompt?.options || [], query, (o) => o.title);
}

function canEveryoneWriteInChannel(guild, channel) {
  if (!guild || !channel) return false;
  const everyone = guild.roles?.everyone || guild.roles?.cache?.get?.(guild.id) || null;

  if (everyone && typeof channel.permissionsFor === 'function') {
    try {
      const perms = channel.permissionsFor(everyone);
      if (perms && typeof perms.has === 'function') {
        return (
          perms.has(PermissionsBitField.Flags.ViewChannel) &&
          perms.has(PermissionsBitField.Flags.SendMessages)
        );
      }
    } catch {
      // Fallback below
    }
  }

  // Fallback for lightweight test mocks without channel.permissionsFor
  const basePerms = everyone?.permissions
    ? new PermissionsBitField(everyone.permissions)
    : new PermissionsBitField([]);
  let canView = basePerms.has(PermissionsBitField.Flags.ViewChannel);
  let canSend = basePerms.has(PermissionsBitField.Flags.SendMessages);

  const ow = channel.permissionOverwrites?.cache?.get?.(guild.id);
  if (ow) {
    if (ow.deny) {
      const denyBits = new PermissionsBitField(ow.deny);
      if (denyBits.has(PermissionsBitField.Flags.ViewChannel)) canView = false;
      if (denyBits.has(PermissionsBitField.Flags.SendMessages)) canSend = false;
    }
    if (ow.allow) {
      const allowBits = new PermissionsBitField(ow.allow);
      if (allowBits.has(PermissionsBitField.Flags.ViewChannel)) canView = true;
      if (allowBits.has(PermissionsBitField.Flags.SendMessages)) canSend = true;
    }
  }

  return canView && canSend;
}

function validateSelfAssignableRoles(guild, roles, member = null) {
  const warnings = [];
  const list = Array.isArray(roles) ? roles.filter(Boolean) : [];
  const owner = isGuildOwner(guild, member);

  for (const role of list) {
    if (guild?.id && role.id === guild.id) {
      return {
        ok: false,
        securityAlert: true,
        critical: true,
        role,
        perms: ['@everyone'],
        error: '🛡️ Securite : impossible d attribuer le role @everyone via l Onboarding.',
      };
    }

    if (role.managed) {
      return {
        ok: false,
        securityAlert: false,
        critical: false,
        role,
        perms: [],
        error:
          'Le role "' +
          role.name +
          '" est gere par une integration (bot/boost) et ne peut pas etre attribue via l Onboarding.',
      };
    }

    const bits = role.permissions
      ? new PermissionsBitField(role.permissions)
      : new PermissionsBitField(0n);

    const criticalHits = CRITICAL_SELF_ASSIGN_PERMS.filter((p) =>
      bits.has(PermissionsBitField.Flags[p])
    );
    if (criticalHits.length > 0) {
      return {
        ok: false,
        securityAlert: true,
        critical: true,
        role,
        perms: criticalHits,
        error:
          '🛡️ Securite : impossible de rendre le role "' +
          role.name +
          '" auto-attribuable via l Onboarding car il possede des permissions critiques (' +
          criticalHits.join(', ') +
          ').',
      };
    }

    const elevatedHits = ELEVATED_SELF_ASSIGN_PERMS.filter((p) =>
      bits.has(PermissionsBitField.Flags[p])
    );
    if (elevatedHits.length > 0) {
      if (!owner) {
        return {
          ok: false,
          securityAlert: true,
          critical: false,
          elevated: true,
          requiresOwner: true,
          role,
          perms: elevatedHits,
          error:
            '🛡️ Securite : seul le proprietaire du serveur peut rendre le role "' +
            role.name +
            '" auto-attribuable via l Onboarding (permissions sensibles : ' +
            elevatedHits.join(', ') +
            ').',
        };
      }
      warnings.push(
        'Le role "' +
          role.name +
          '" confere des permissions sensibles (' +
          elevatedHits.join(', ') +
          ') aux membres qui le choisissent.'
      );
    }
  }

  return { ok: true, warnings };
}

function diagnoseOnboardingCompliance(guild, snapshot) {
  const isCommunity = isCommunityGuild(guild);
  const mode =
    snapshot?.mode === GuildOnboardingMode.OnboardingAdvanced || snapshot?.mode === 1
      ? GuildOnboardingMode.OnboardingAdvanced
      : GuildOnboardingMode.OnboardingDefault;

  const issues = [];
  const warnings = [];
  const orphanChannelIds = [];
  const orphanRoleIds = [];
  const privilegedRoles = [];

  if (!isCommunity) {
    issues.push('Le mode Communaute Discord n est pas active sur ce serveur.');
  }

  const seenOrphanChannels = new Set();
  const seenOrphanRoles = new Set();
  const seenPrivRoles = new Set();

  const validDefaultChannels = [];
  let writableDefaultCount = 0;

  for (const chId of snapshot?.defaultChannels || []) {
    const ch = guild?.channels?.cache?.get?.(chId) || null;
    if (!ch) {
      if (!seenOrphanChannels.has(chId)) {
        seenOrphanChannels.add(chId);
        orphanChannelIds.push(chId);
      }
      continue;
    }
    validDefaultChannels.push(ch);
    if (canEveryoneWriteInChannel(guild, ch)) {
      writableDefaultCount += 1;
    }
  }

  const coveredChannelMap = new Map(validDefaultChannels.map((c) => [c.id, c]));

  for (const p of snapshot?.prompts || []) {
    for (const o of p.options || []) {
      for (const chId of o.channels || []) {
        const ch = guild?.channels?.cache?.get?.(chId) || null;
        if (!ch) {
          if (!seenOrphanChannels.has(chId)) {
            seenOrphanChannels.add(chId);
            orphanChannelIds.push(chId);
          }
          continue;
        }
        if (p.inOnboarding && !coveredChannelMap.has(ch.id)) {
          coveredChannelMap.set(ch.id, ch);
        }
      }

      for (const roleId of o.roles || []) {
        const role = guild?.roles?.cache?.get?.(roleId) || null;
        if (!role) {
          if (!seenOrphanRoles.has(roleId)) {
            seenOrphanRoles.add(roleId);
            orphanRoleIds.push(roleId);
          }
          continue;
        }
        const bits = role.permissions
          ? new PermissionsBitField(role.permissions)
          : new PermissionsBitField(0n);
        const flagged = [...CRITICAL_SELF_ASSIGN_PERMS, ...ELEVATED_SELF_ASSIGN_PERMS].filter((perm) =>
          bits.has(PermissionsBitField.Flags[perm])
        );
        if (flagged.length > 0 && !seenPrivRoles.has(role.id)) {
          seenPrivRoles.add(role.id);
          privilegedRoles.push({ id: role.id, name: role.name, perms: flagged });
        }
      }
    }
  }

  const defaultCount = validDefaultChannels.length;
  const coveredChannels = [...coveredChannelMap.values()];
  const coveredCount = coveredChannels.length;
  const coveredWritableCount = coveredChannels.filter((c) =>
    canEveryoneWriteInChannel(guild, c)
  ).length;

  const effectiveTotal =
    mode === GuildOnboardingMode.OnboardingAdvanced ? coveredCount : defaultCount;
  const effectiveWritable =
    mode === GuildOnboardingMode.OnboardingAdvanced ? coveredWritableCount : writableDefaultCount;

  if (effectiveTotal < MIN_ONBOARDING_DEFAULT_CHANNELS) {
    issues.push(
      `Minimum ${MIN_ONBOARDING_DEFAULT_CHANNELS} salons requis (actuellement ${effectiveTotal}/${MIN_ONBOARDING_DEFAULT_CHANNELS}).`
    );
  }
  if (effectiveWritable < MIN_ONBOARDING_WRITABLE_CHANNELS) {
    issues.push(
      `Au moins ${MIN_ONBOARDING_WRITABLE_CHANNELS} salons doivent autoriser @everyone a ecrire (actuellement ${effectiveWritable}/${MIN_ONBOARDING_WRITABLE_CHANNELS}).`
    );
  }

  if (orphanChannelIds.length > 0) {
    warnings.push(
      `${orphanChannelIds.length} salon(s) introuvable(s)/supprime(s) encore reference(s) (${orphanChannelIds.join(', ')}).`
    );
  }
  if (orphanRoleIds.length > 0) {
    warnings.push(
      `${orphanRoleIds.length} role(s) introuvable(s)/supprime(s) encore reference(s) (${orphanRoleIds.join(', ')}).`
    );
  }
  if (privilegedRoles.length > 0) {
    warnings.push(
      'Role(s) auto-attribuable(s) avec permissions elevees : ' +
        privilegedRoles.map((r) => `${r.name} [${r.perms.join(', ')}]`).join('; ')
    );
  }

  return {
    ok: isCommunity && issues.length === 0,
    isCommunity,
    mode,
    defaultCount,
    writableDefaultCount,
    coveredCount,
    coveredWritableCount,
    issues,
    warnings,
    orphanChannelIds,
    orphanRoleIds,
    privilegedRoles,
  };
}

async function findOnboardingAndWelcomeReferences(guild, { channelId = null, roleId = null } = {}) {
  if (!guild || (!channelId && !roleId) || !isCommunityGuild(guild)) {
    return [];
  }

  const refs = [];

  if (typeof guild.fetchOnboarding === 'function') {
    try {
      const onboarding = await guild.fetchOnboarding();
      const snap = serializeOnboardingSnapshot(onboarding);
      if (channelId && snap.defaultChannels.includes(channelId)) {
        refs.push('salon par defaut de l Onboarding');
      }
      for (const prompt of snap.prompts) {
        for (const opt of prompt.options) {
          const matchesChannel = channelId && opt.channels.includes(channelId);
          const matchesRole = roleId && opt.roles.includes(roleId);
          if (matchesChannel || matchesRole) {
            refs.push(
              `question Onboarding "${prompt.title}" (option "${opt.title}")`
            );
          }
        }
      }
    } catch {
      // Best-effort check: ignore unavailable onboarding
    }
  }

  if (channelId && typeof guild.fetchWelcomeScreen === 'function') {
    try {
      const ws = await guild.fetchWelcomeScreen();
      const snap = serializeWelcomeScreenSnapshot(ws, guild);
      if (snap.welcomeChannels.some((wc) => wc.channel === channelId)) {
        refs.push('Ecran de bienvenue');
      }
    } catch {
      // Best-effort check: ignore 404 / unavailable welcome screen
    }
  }

  return [...new Set(refs)];
}

function formatChannelLabel(guild, channelId, { member = null, canMemberViewChannel = null } = {}) {
  const ch = guild?.channels?.cache?.get?.(channelId) || null;
  if (!ch) return `salon supprime (id: ${channelId})`;
  if (typeof canMemberViewChannel === 'function' && !canMemberViewChannel(ch, member, guild)) {
    return null;
  }
  return `#${ch.name} (id: ${ch.id})`;
}

function formatOnboardingSummary(
  guild,
  snapshot,
  { member = null, canMemberViewChannel = null, includeAudit = true } = {}
) {
  const lines = [];
  lines.push(`Configuration Onboarding / Salons et roles de "${guild.name}" :`);
  lines.push(`- Statut : ${snapshot.enabled ? 'Active' : 'Desactive'}`);
  lines.push(`- Mode : ${getOnboardingModeLabel(snapshot.mode)}`);

  const visibleDefaults = [];
  let hiddenDefaultsCount = 0;
  for (const chId of snapshot.defaultChannels || []) {
    const label = formatChannelLabel(guild, chId, { member, canMemberViewChannel });
    if (label === null) {
      hiddenDefaultsCount += 1;
    } else {
      visibleDefaults.push(label);
    }
  }
  const defaultSuffix =
    hiddenDefaultsCount > 0 ? ` (+ ${hiddenDefaultsCount} salon(s) prive(s) masque(s))` : '';
  lines.push(
    `- Salons par defaut (${visibleDefaults.length}) : ` +
      (visibleDefaults.length ? visibleDefaults.join(', ') : '(aucun)') +
      defaultSuffix
  );

  const prompts = snapshot.prompts || [];
  const onboardingPrompts = prompts.filter((p) => p.inOnboarding);
  const customizeOnlyPrompts = prompts.filter((p) => !p.inOnboarding);

  const renderPromptBlock = (p) => {
    const flags = [
      getPromptTypeLabel(p.type),
      p.singleSelect ? 'choix unique' : 'choix multiples',
      p.required ? 'obligatoire' : 'facultative',
    ];
    lines.push(`  * "${p.title}" (id: ${p.id || 'nouveau'}, ${flags.join(', ')})`);
    for (const o of p.options || []) {
      const emojiPrefix = formatEmojiDisplay(o.emoji);
      const roleLabels = (o.roles || []).map((rId) => {
        const r = guild?.roles?.cache?.get?.(rId);
        return r ? `${r.name} (id: ${r.id})` : `role supprime (${rId})`;
      });
      const chanLabels = [];
      let hiddenChans = 0;
      for (const chId of o.channels || []) {
        const lbl = formatChannelLabel(guild, chId, { member, canMemberViewChannel });
        if (lbl === null) hiddenChans += 1;
        else chanLabels.push(lbl);
      }
      const targets = [];
      if (roleLabels.length) targets.push('roles: ' + roleLabels.join(', '));
      if (chanLabels.length) targets.push('salons: ' + chanLabels.join(', '));
      if (hiddenChans > 0) targets.push(`+${hiddenChans} salon(s) masque(s)`);
      const descPart = o.description ? ` — ${o.description}` : '';
      lines.push(
        `    - ${emojiPrefix ? emojiPrefix + ' ' : ''}${o.title} (id: ${o.id || 'nouveau'})${descPart}` +
          (targets.length ? ` [${targets.join(' | ')}]` : '')
      );
    }
  };

  lines.push(`- Questions a l accueil + Salons et roles (${onboardingPrompts.length}) :`);
  if (onboardingPrompts.length === 0) {
    lines.push('  (aucune)');
  } else {
    for (const p of onboardingPrompts) renderPromptBlock(p);
  }

  lines.push(`- Questions Salons et roles uniquement (${customizeOnlyPrompts.length}) :`);
  if (customizeOnlyPrompts.length === 0) {
    lines.push('  (aucune)');
  } else {
    for (const p of customizeOnlyPrompts) renderPromptBlock(p);
  }

  if (includeAudit) {
    const diag = diagnoseOnboardingCompliance(guild, snapshot);
    lines.push('- Diagnostic de conformite :');
    lines.push(
      `  * Mode Communaute : ${diag.isCommunity ? 'Oui' : 'Non'} | Salons par defaut : ${diag.defaultCount}/${MIN_ONBOARDING_DEFAULT_CHANNELS} (dont ${diag.writableDefaultCount}/${MIN_ONBOARDING_WRITABLE_CHANNELS} ecrivables par @everyone)`
    );
    if (diag.mode === GuildOnboardingMode.OnboardingAdvanced) {
      lines.push(
        `  * Couverture mode Avance : ${diag.coveredCount}/${MIN_ONBOARDING_DEFAULT_CHANNELS} salons (dont ${diag.coveredWritableCount}/${MIN_ONBOARDING_WRITABLE_CHANNELS} ecrivables)`
      );
    }
    if (diag.issues.length > 0) {
      lines.push('  * Blocages : ' + diag.issues.join(' ; '));
    }
    if (diag.warnings.length > 0) {
      lines.push('  * Avertissements : ' + diag.warnings.join(' ; '));
    }
    if (diag.ok && diag.warnings.length === 0) {
      lines.push('  * Conforme aux exigences Discord.');
    }
  }

  lines.push(
    '- Note Guide du serveur / Taches de depart : non modifiable via l API publique Discord (parametrage manuel dans Discord -> Onboarding -> Guide du serveur).'
  );

  return lines.join('\n');
}

function formatWelcomeScreenSummary(
  guild,
  snapshot,
  { member = null, canMemberViewChannel = null, onboardingEnabled = false } = {}
) {
  const lines = [];
  lines.push(`Ecran de bienvenue de "${guild.name}" :`);
  lines.push(`- Statut : ${snapshot.enabled ? 'Active' : 'Desactive'}`);
  lines.push(
    `- Description : ${snapshot.description ? snapshot.description : '(aucune)'}`
  );

  const visibleChannels = [];
  let hiddenCount = 0;
  for (const wc of snapshot.welcomeChannels || []) {
    const label = formatChannelLabel(guild, wc.channel, { member, canMemberViewChannel });
    if (label === null) {
      hiddenCount += 1;
      continue;
    }
    const emojiPart = formatEmojiDisplay(wc.emoji);
    visibleChannels.push(
      `  * ${emojiPart ? emojiPart + ' ' : ''}${label} — ${wc.description || '(sans description)'}`
    );
  }

  lines.push(`- Salons mis en avant (${visibleChannels.length}/${MAX_WELCOME_CHANNELS}) :`);
  if (visibleChannels.length === 0) {
    lines.push('  (aucun)');
  } else {
    lines.push(...visibleChannels);
  }
  if (hiddenCount > 0) {
    lines.push(`  (+ ${hiddenCount} salon(s) prive(s) masque(s))`);
  }

  if (onboardingEnabled) {
    lines.push(
      '- Note : l Onboarding complet etant actif sur ce serveur, Discord affiche l Onboarding a la place de l ancien Ecran de bienvenue.'
    );
  }

  return lines.join('\n');
}

module.exports = {
  MAX_PROMPT_TITLE_LEN,
  MAX_OPTION_TITLE_LEN,
  MAX_OPTION_DESC_LEN,
  MAX_WELCOME_DESC_LEN,
  MAX_WELCOME_CHANNEL_DESC_LEN,
  MAX_WELCOME_CHANNELS,
  MIN_ONBOARDING_DEFAULT_CHANNELS,
  MIN_ONBOARDING_WRITABLE_CHANNELS,
  CRITICAL_SELF_ASSIGN_PERMS,
  ELEVATED_SELF_ASSIGN_PERMS,
  WELCOME_SUPPORTED_CHANNEL_TYPES,
  ONBOARDING_SUPPORTED_CHANNEL_TYPES,
  toIterableArray,
  extractIdList,
  isCommunityGuild,
  isResourceChannel,
  resolvePromptType,
  getPromptTypeLabel,
  resolveOnboardingMode,
  getOnboardingModeLabel,
  findCachedGuildEmoji,
  resolveGuildEmojiInput,
  formatEmojiDisplay,
  stripLeadingEmojiFromTitle,
  serializeOnboardingSnapshot,
  serializeWelcomeScreenSnapshot,
  findPromptInSnapshot,
  findOptionInPrompt,
  canEveryoneWriteInChannel,
  validateSelfAssignableRoles,
  diagnoseOnboardingCompliance,
  findOnboardingAndWelcomeReferences,
  formatOnboardingSummary,
  formatWelcomeScreenSummary,
};
