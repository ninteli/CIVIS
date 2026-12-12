const {
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleKeywordPresetType,
  AutoModerationRuleTriggerType,
  ChannelType,
  PermissionsBitField,
} = require('discord.js');
const {
  normalizeKey,
  extractSnowflakeId,
  parseOptionalBoolean,
} = require('./channel-types');
const { isGuildOwner } = require('./permissions');

const ARCHIVED_AUTOMOD_PREFIX = '[Archivé] ';
const MAX_RULE_NAME_LEN = 100;
const MAX_KEYWORD_FILTER = 1000;
const MAX_KEYWORD_LEN = 60;
const MAX_REGEX_PATTERNS = 10;
const MAX_REGEX_LEN = 260;
const MAX_ALLOW_LIST_KEYWORD = 100;
const MAX_ALLOW_LIST_PRESET = 1000;
const MAX_ALLOW_LIST_LEN = 60;
const MIN_MENTION_LIMIT = 1;
const MAX_MENTION_LIMIT = 50;
const MAX_CUSTOM_MESSAGE_LEN = 150;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 2419200; // 28 jours
const MAX_EXEMPT_ROLES = 20;
const MAX_EXEMPT_CHANNELS = 50;

const AUTOMOD_TRIGGER_QUOTAS = {
  [AutoModerationRuleTriggerType.Keyword]: 6,
  [AutoModerationRuleTriggerType.Spam]: 1,
  [AutoModerationRuleTriggerType.KeywordPreset]: 1,
  [AutoModerationRuleTriggerType.MentionSpam]: 1,
  [AutoModerationRuleTriggerType.MemberProfile]: 1,
};

const AUTOMOD_ALERT_CHANNEL_TYPES = new Set([
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

const AUTOMOD_EXEMPT_CHANNEL_TYPES = new Set([
  ChannelType.GuildCategory,
  ChannelType.GuildText,
  ChannelType.GuildAnnouncement,
  ChannelType.GuildForum,
  ChannelType.GuildVoice,
  ChannelType.GuildStageVoice,
  ChannelType.GuildMedia,
  ChannelType.PublicThread,
  ChannelType.PrivateThread,
  ChannelType.AnnouncementThread,
]);

const TRIGGER_DEFINITIONS = [
  {
    type: AutoModerationRuleTriggerType.Keyword,
    key: 'keyword',
    label: 'Mots-cles (Keyword)',
    aliases: [
      '1',
      'keyword',
      'keywords',
      'mot_cle',
      'mots_cles',
      'motcle',
      'motscles',
      'mot',
      'mots',
      'filtre_mots',
      'regex',
    ],
  },
  {
    type: AutoModerationRuleTriggerType.Spam,
    key: 'spam',
    label: 'Spam (Spam)',
    aliases: ['3', 'spam', 'anti_spam', 'antispam', 'message_spam'],
  },
  {
    type: AutoModerationRuleTriggerType.KeywordPreset,
    key: 'keyword_preset',
    label: 'Liste predefinie (KeywordPreset)',
    aliases: [
      '4',
      'keyword_preset',
      'keywordpreset',
      'preset',
      'presets',
      'liste_predefinie',
      'listes_predefinies',
      'predefini',
    ],
  },
  {
    type: AutoModerationRuleTriggerType.MentionSpam,
    key: 'mention_spam',
    label: 'Spam de mentions (MentionSpam)',
    aliases: [
      '5',
      'mention_spam',
      'mentionspam',
      'mention',
      'mentions',
      'spam_mentions',
      'spam_de_mentions',
      'anti_mentions',
      'antimentions',
      'anti_mention',
    ],
  },
  {
    type: AutoModerationRuleTriggerType.MemberProfile,
    key: 'member_profile',
    label: 'Profil membre (MemberProfile)',
    aliases: [
      '6',
      'member_profile',
      'memberprofile',
      'profil',
      'profil_membre',
      'profils_membres',
      'pseudo',
      'pseudos',
      'nom_membre',
    ],
  },
];

const PRESET_DEFINITIONS = [
  {
    value: AutoModerationRuleKeywordPresetType.Profanity,
    key: 'profanity',
    label: 'Grossieretes (Profanity)',
    aliases: [
      '1',
      'profanity',
      'grossierete',
      'grossieretes',
      'vulgarite',
      'vulgarites',
      'insulte',
      'insultes',
      'jurons',
    ],
  },
  {
    value: AutoModerationRuleKeywordPresetType.SexualContent,
    key: 'sexual_content',
    label: 'Contenu sexuel (SexualContent)',
    aliases: [
      '2',
      'sexual_content',
      'sexualcontent',
      'sexual',
      'sexuel',
      'contenu_sexuel',
      'nsfw',
    ],
  },
  {
    value: AutoModerationRuleKeywordPresetType.Slurs,
    key: 'slurs',
    label: 'Injures / Haine (Slurs)',
    aliases: [
      '3',
      'slurs',
      'slur',
      'injure',
      'injures',
      'haine',
      'discriminatoire',
      'discriminatoires',
    ],
  },
];

const ACTION_DEFINITIONS = [
  {
    type: AutoModerationActionType.BlockMessage,
    key: 'block_message',
    label: 'Bloquer le message',
    aliases: ['1', 'block_message', 'blockmessage', 'block', 'bloquer', 'bloquer_message'],
  },
  {
    type: AutoModerationActionType.SendAlertMessage,
    key: 'send_alert_message',
    label: 'Alerte salon',
    aliases: [
      '2',
      'send_alert_message',
      'sendalertmessage',
      'alert',
      'alerte',
      'alerte_salon',
      'log',
    ],
  },
  {
    type: AutoModerationActionType.Timeout,
    key: 'timeout',
    label: 'Exclusion temporaire (Timeout)',
    aliases: ['3', 'timeout', 'mute', 'exclusion', 'exclure', 'exclusion_temporaire'],
  },
  {
    type: AutoModerationActionType.BlockMemberInteraction,
    key: 'block_member_interaction',
    label: 'Bloquer interactions membre',
    aliases: [
      '4',
      'block_member_interaction',
      'blockmemberinteraction',
      'block_interaction',
      'bloquer_interactions',
      'bloquer_interaction',
    ],
  },
];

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
    const raw =
      typeof val === 'string'
        ? val
        : val?.id || val?.channelId || val?.roleId || null;
    const id = raw ? String(raw).trim() : null;
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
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

function canMemberManageAutoMod(guild, member) {
  if (!member) return true;
  if (isGuildOwner(guild, member)) return true;
  return Boolean(
    member.permissions?.has?.(PermissionsBitField.Flags.Administrator) ||
      member.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)
  );
}

function normalizeToken(raw) {
  return normalizeKey(raw).replace(/[\s-]+/g, '_');
}

function resolveTriggerType(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return {
      ok: false,
      error:
        'Type de declencheur AutoMod manquant ("trigger_type" : keyword, spam, keyword_preset, mention_spam ou member_profile).',
    };
  }
  if (typeof raw === 'number') {
    const byNum = TRIGGER_DEFINITIONS.find((d) => d.type === raw);
    if (byNum) return { ok: true, type: byNum.type, key: byNum.key, label: byNum.label };
  }
  const norm = normalizeToken(raw);
  const found = TRIGGER_DEFINITIONS.find((d) => d.aliases.includes(norm));
  if (found) {
    return { ok: true, type: found.type, key: found.key, label: found.label };
  }
  return {
    ok: false,
    error:
      'Type de declencheur AutoMod invalide : "' +
      raw +
      '". Types autorises : keyword, spam, keyword_preset, mention_spam, member_profile.',
  };
}

function getTriggerTypeLabel(type) {
  const found = TRIGGER_DEFINITIONS.find((d) => d.type === type);
  return found ? found.label : String(type ?? 'inconnu');
}

function getTriggerTypeKey(type) {
  const found = TRIGGER_DEFINITIONS.find((d) => d.type === type);
  return found ? found.key : String(type ?? 'unknown');
}

function getEventTypeForTrigger(triggerType) {
  return triggerType === AutoModerationRuleTriggerType.MemberProfile
    ? AutoModerationRuleEventType.MemberUpdate
    : AutoModerationRuleEventType.MessageSend;
}

function getEventTypeLabel(eventType) {
  return eventType === AutoModerationRuleEventType.MemberUpdate
    ? 'Profil membre (MemberUpdate)'
    : 'Envoi de message (MessageSend)';
}

function getPresetLabel(preset) {
  const found = PRESET_DEFINITIONS.find((p) => p.value === preset);
  return found ? found.label : String(preset ?? 'inconnu');
}

function getPresetKey(preset) {
  const found = PRESET_DEFINITIONS.find((p) => p.value === preset);
  return found ? found.key : String(preset ?? 'unknown');
}

function resolveKeywordPresets(raw) {
  const items = parseStringList(raw, { splitCommas: true });
  if (!items || items.length === 0) {
    return {
      ok: false,
      error:
        'Parametre "presets" vide. Valeurs autorisees : profanity (grossieretes), sexual_content (sexuel), slurs (injures).',
    };
  }
  const presets = [];
  const seen = new Set();
  for (const item of items) {
    const norm = normalizeToken(item);
    const found = PRESET_DEFINITIONS.find((p) => p.aliases.includes(norm));
    if (!found) {
      return {
        ok: false,
        error:
          'Preset AutoMod invalide : "' +
          item +
          '". Valeurs autorisees : profanity, sexual_content, slurs.',
      };
    }
    if (!seen.has(found.value)) {
      seen.add(found.value);
      presets.push(found.value);
    }
  }
  return { ok: true, presets };
}

function resolveActionType(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: false, error: 'Type d action AutoMod manquant.' };
  }
  if (typeof raw === 'number') {
    const byNum = ACTION_DEFINITIONS.find((d) => d.type === raw);
    if (byNum) return { ok: true, type: byNum.type, key: byNum.key, label: byNum.label };
  }
  const norm = normalizeToken(raw);
  const found = ACTION_DEFINITIONS.find((d) => d.aliases.includes(norm));
  if (found) {
    return { ok: true, type: found.type, key: found.key, label: found.label };
  }
  return {
    ok: false,
    error:
      'Type d action AutoMod invalide : "' +
      raw +
      '". Types autorises : block_message, send_alert_message, timeout, block_member_interaction.',
  };
}

function getActionTypeLabel(type) {
  const found = ACTION_DEFINITIONS.find((d) => d.type === type);
  return found ? found.label : `Action(${type})`;
}

function getActionTypeKey(type) {
  const found = ACTION_DEFINITIONS.find((d) => d.type === type);
  return found ? found.key : String(type ?? 'unknown');
}

function getAllowedActionTypesForTrigger(triggerType) {
  if (triggerType === AutoModerationRuleTriggerType.MemberProfile) {
    return [
      AutoModerationActionType.BlockMemberInteraction,
      AutoModerationActionType.SendAlertMessage,
    ];
  }
  if (
    triggerType === AutoModerationRuleTriggerType.Spam ||
    triggerType === AutoModerationRuleTriggerType.KeywordPreset
  ) {
    return [
      AutoModerationActionType.BlockMessage,
      AutoModerationActionType.SendAlertMessage,
    ];
  }
  return [
    AutoModerationActionType.BlockMessage,
    AutoModerationActionType.SendAlertMessage,
    AutoModerationActionType.Timeout,
  ];
}

function parseStringList(raw, { splitCommas = true } = {}) {
  if (raw === undefined || raw === null) return null;
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map((x) => String(x ?? '').trim());
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.includes('\n')) {
      items = trimmed.split('\n').map((s) => s.trim());
    } else if (splitCommas && trimmed.includes(',')) {
      items = trimmed.split(',').map((s) => s.trim());
    } else {
      items = [trimmed];
    }
  } else {
    items = [String(raw).trim()];
  }

  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function applyIncrementalList(existing, { replace, add, remove, caseInsensitive = true } = {}) {
  let list = Array.isArray(replace) ? [...replace] : Array.isArray(existing) ? [...existing] : [];
  if (Array.isArray(add) && add.length > 0) {
    const existingKeys = new Set(list.map((x) => (caseInsensitive ? x.toLowerCase() : x)));
    for (const item of add) {
      const k = caseInsensitive ? item.toLowerCase() : item;
      if (!existingKeys.has(k)) {
        existingKeys.add(k);
        list.push(item);
      }
    }
  }
  if (Array.isArray(remove) && remove.length > 0) {
    const removeKeys = new Set(remove.map((x) => (caseInsensitive ? x.toLowerCase() : x)));
    list = list.filter((item) => !removeKeys.has(caseInsensitive ? item.toLowerCase() : item));
  }
  return list;
}

function sanitizeTriggerMetadataForApi(triggerType, meta) {
  if (triggerType === AutoModerationRuleTriggerType.Spam) {
    return undefined;
  }
  if (
    triggerType === AutoModerationRuleTriggerType.Keyword ||
    triggerType === AutoModerationRuleTriggerType.MemberProfile
  ) {
    return {
      keywordFilter: Array.isArray(meta?.keywordFilter) ? [...meta.keywordFilter] : [],
      regexPatterns: Array.isArray(meta?.regexPatterns) ? [...meta.regexPatterns] : [],
      allowList: Array.isArray(meta?.allowList) ? [...meta.allowList] : [],
    };
  }
  if (triggerType === AutoModerationRuleTriggerType.KeywordPreset) {
    return {
      presets: Array.isArray(meta?.presets) ? [...meta.presets] : [],
      allowList: Array.isArray(meta?.allowList) ? [...meta.allowList] : [],
    };
  }
  if (triggerType === AutoModerationRuleTriggerType.MentionSpam) {
    return {
      mentionTotalLimit:
        typeof meta?.mentionTotalLimit === 'number' ? meta.mentionTotalLimit : null,
      mentionRaidProtectionEnabled: Boolean(meta?.mentionRaidProtectionEnabled),
    };
  }
  return undefined;
}

function hasNonEmptyListArg(val, splitCommas = true) {
  const parsed = parseStringList(val, { splitCommas });
  return Array.isArray(parsed) && parsed.length > 0;
}

function shallowJsonEqual(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function buildTriggerMetadata({ triggerType, args = {}, existingMeta = null, isEdit = false }) {
  const rawKeywords = args.keywords ?? args.keyword_filter ?? args.keywordFilter;
  const rawAddKeywords = args.add_keywords;
  const rawRemoveKeywords = args.remove_keywords;
  const rawRegex = args.regex_patterns ?? args.regexPatterns;
  const rawAddRegex = args.add_regex_patterns;
  const rawRemoveRegex = args.remove_regex_patterns;
  const rawPresets = args.presets;
  const rawAllowList = args.allow_list ?? args.allowList;
  const rawAddAllowList = args.add_allow_list;
  const rawRemoveAllowList = args.remove_allow_list;
  const rawMentionLimit = args.mention_total_limit ?? args.mentionTotalLimit;
  const rawMentionRaid =
    args.mention_raid_protection ??
    args.mentionRaidProtectionEnabled ??
    args.mention_raid_protection_enabled;

  const isKeywordOrProfile =
    triggerType === AutoModerationRuleTriggerType.Keyword ||
    triggerType === AutoModerationRuleTriggerType.MemberProfile;
  const isPreset = triggerType === AutoModerationRuleTriggerType.KeywordPreset;
  const isMentionSpam = triggerType === AutoModerationRuleTriggerType.MentionSpam;
  const isSpam = triggerType === AutoModerationRuleTriggerType.Spam;

  // Verification stricte d'incompatibilite par triggerType
  if (
    !isKeywordOrProfile &&
    (hasNonEmptyListArg(rawKeywords) ||
      hasNonEmptyListArg(rawAddKeywords) ||
      hasNonEmptyListArg(rawRemoveKeywords) ||
      hasNonEmptyListArg(rawRegex, false) ||
      hasNonEmptyListArg(rawAddRegex, false) ||
      hasNonEmptyListArg(rawRemoveRegex, false))
  ) {
    return {
      ok: false,
      error:
        'Les filtres "keywords" et "regex_patterns" sont utilisables uniquement avec les regles keyword ou member_profile.',
    };
  }

  if (!isPreset && hasNonEmptyListArg(rawPresets)) {
    return {
      ok: false,
      error:
        'Le parametre "presets" est utilisable uniquement avec une regle keyword_preset.',
    };
  }

  if (
    (isSpam || isMentionSpam) &&
    (hasNonEmptyListArg(rawAllowList) ||
      hasNonEmptyListArg(rawAddAllowList) ||
      hasNonEmptyListArg(rawRemoveAllowList))
  ) {
    return {
      ok: false,
      error:
        'La liste d exceptions "allow_list" n est pas supportee sur les regles spam ou mention_spam.',
    };
  }

  if (
    !isMentionSpam &&
    ((rawMentionLimit !== undefined && rawMentionLimit !== null && String(rawMentionLimit).trim() !== '') ||
      parseOptionalBoolean(rawMentionRaid) === true)
  ) {
    return {
      ok: false,
      error:
        'Les parametres "mention_total_limit" et "mention_raid_protection" sont reserves aux regles mention_spam.',
    };
  }

  if (isSpam) {
    return { ok: true, triggerMetadata: undefined, changed: false };
  }

  const prevSanitized = existingMeta
    ? sanitizeTriggerMetadataForApi(triggerType, existingMeta)
    : sanitizeTriggerMetadataForApi(triggerType, {});

  if (isKeywordOrProfile) {
    const keywordFilter = applyIncrementalList(prevSanitized.keywordFilter, {
      replace: parseStringList(rawKeywords, { splitCommas: true }),
      add: parseStringList(rawAddKeywords, { splitCommas: true }),
      remove: parseStringList(rawRemoveKeywords, { splitCommas: true }),
      caseInsensitive: true,
    });
    const regexPatterns = applyIncrementalList(prevSanitized.regexPatterns, {
      replace: parseStringList(rawRegex, { splitCommas: false }),
      add: parseStringList(rawAddRegex, { splitCommas: false }),
      remove: parseStringList(rawRemoveRegex, { splitCommas: false }),
      caseInsensitive: false,
    });
    const allowList = applyIncrementalList(prevSanitized.allowList, {
      replace: parseStringList(rawAllowList, { splitCommas: true }),
      add: parseStringList(rawAddAllowList, { splitCommas: true }),
      remove: parseStringList(rawRemoveAllowList, { splitCommas: true }),
      caseInsensitive: true,
    });

    if (keywordFilter.length === 0 && regexPatterns.length === 0) {
      return {
        ok: false,
        error:
          'Une regle ' +
          getTriggerTypeKey(triggerType) +
          ' doit contenir au moins un mot-cle ("keywords") ou une regex ("regex_patterns").',
      };
    }
    if (keywordFilter.length > MAX_KEYWORD_FILTER) {
      return {
        ok: false,
        error: `Maximum ${MAX_KEYWORD_FILTER} mots-cles autorises dans "keywords".`,
      };
    }
    const longKw = keywordFilter.find((k) => k.length > MAX_KEYWORD_LEN);
    if (longKw) {
      return {
        ok: false,
        error: `Le mot-cle "${longKw.slice(0, 30)}..." depasse ${MAX_KEYWORD_LEN} caracteres.`,
      };
    }
    if (regexPatterns.length > MAX_REGEX_PATTERNS) {
      return {
        ok: false,
        error: `Maximum ${MAX_REGEX_PATTERNS} expressions regulieres autorisees dans "regex_patterns".`,
      };
    }
    const longRx = regexPatterns.find((r) => r.length > MAX_REGEX_LEN);
    if (longRx) {
      return {
        ok: false,
        error: `Une expression reguliere depasse ${MAX_REGEX_LEN} caracteres.`,
      };
    }
    if (allowList.length > MAX_ALLOW_LIST_KEYWORD) {
      return {
        ok: false,
        error: `Maximum ${MAX_ALLOW_LIST_KEYWORD} entrees autorisees dans "allow_list".`,
      };
    }
    const longAllow = allowList.find((a) => a.length > MAX_ALLOW_LIST_LEN);
    if (longAllow) {
      return {
        ok: false,
        error: `Une entree de "allow_list" depasse ${MAX_ALLOW_LIST_LEN} caracteres.`,
      };
    }

    const nextMeta = { keywordFilter, regexPatterns, allowList };
    return {
      ok: true,
      triggerMetadata: nextMeta,
      changed: isEdit ? !shallowJsonEqual(prevSanitized, nextMeta) : true,
    };
  }

  if (isPreset) {
    let presets = [...prevSanitized.presets];
    if (rawPresets !== undefined) {
      const presRes = resolveKeywordPresets(rawPresets);
      if (!presRes.ok) return presRes;
      presets = presRes.presets;
    }
    if (presets.length === 0) {
      return {
        ok: false,
        error:
          'Une regle keyword_preset doit definir au moins un preset ("presets" : profanity, sexual_content, slurs).',
      };
    }
    const allowList = applyIncrementalList(prevSanitized.allowList, {
      replace: parseStringList(rawAllowList, { splitCommas: true }),
      add: parseStringList(rawAddAllowList, { splitCommas: true }),
      remove: parseStringList(rawRemoveAllowList, { splitCommas: true }),
      caseInsensitive: true,
    });
    if (allowList.length > MAX_ALLOW_LIST_PRESET) {
      return {
        ok: false,
        error: `Maximum ${MAX_ALLOW_LIST_PRESET} entrees autorisees dans "allow_list" pour keyword_preset.`,
      };
    }
    const longAllow = allowList.find((a) => a.length > MAX_ALLOW_LIST_LEN);
    if (longAllow) {
      return {
        ok: false,
        error: `Une entree de "allow_list" depasse ${MAX_ALLOW_LIST_LEN} caracteres.`,
      };
    }
    const nextMeta = { presets, allowList };
    return {
      ok: true,
      triggerMetadata: nextMeta,
      changed: isEdit ? !shallowJsonEqual(prevSanitized, nextMeta) : true,
    };
  }

  // MentionSpam
  let mentionTotalLimit = prevSanitized.mentionTotalLimit;
  if (rawMentionLimit !== undefined && rawMentionLimit !== null && String(rawMentionLimit).trim() !== '') {
    const num = Number(rawMentionLimit);
    if (!Number.isInteger(num) || num < MIN_MENTION_LIMIT || num > MAX_MENTION_LIMIT) {
      return {
        ok: false,
        error: `Le parametre "mention_total_limit" doit etre un entier entre ${MIN_MENTION_LIMIT} et ${MAX_MENTION_LIMIT}.`,
      };
    }
    mentionTotalLimit = num;
  }
  if (mentionTotalLimit === null || mentionTotalLimit === undefined) {
    return {
      ok: false,
      error: `Il manque "mention_total_limit" (entier entre ${MIN_MENTION_LIMIT} et ${MAX_MENTION_LIMIT}) pour la regle mention_spam.`,
    };
  }

  let mentionRaidProtectionEnabled = Boolean(prevSanitized.mentionRaidProtectionEnabled);
  if (rawMentionRaid !== undefined) {
    const parsedRaid = parseOptionalBoolean(rawMentionRaid);
    if (parsedRaid === undefined) {
      return {
        ok: false,
        error: 'Parametre "mention_raid_protection" invalide (true ou false attendu).',
      };
    }
    mentionRaidProtectionEnabled = parsedRaid;
  }

  const nextMeta = { mentionTotalLimit, mentionRaidProtectionEnabled };
  return {
    ok: true,
    triggerMetadata: nextMeta,
    changed: isEdit ? !shallowJsonEqual(prevSanitized, nextMeta) : true,
  };
}

function normalizeActionForApi(action) {
  if (!action || typeof action !== 'object') return null;
  const type = action.type;
  const meta = action.metadata || {};
  if (type === AutoModerationActionType.SendAlertMessage) {
    const ch = meta.channelId ?? meta.channel ?? meta.channel_id ?? null;
    return {
      type,
      metadata: {
        channel: ch ? String(ch) : null,
      },
    };
  }
  if (type === AutoModerationActionType.Timeout) {
    const dur = meta.durationSeconds ?? meta.duration_seconds ?? null;
    return {
      type,
      metadata: {
        durationSeconds: Number(dur),
      },
    };
  }
  const msg = meta.customMessage ?? meta.custom_message ?? null;
  const cleanMsg = msg !== null && msg !== undefined ? String(msg).trim() : '';
  return cleanMsg
    ? { type, metadata: { customMessage: cleanMsg } }
    : { type };
}

function sortNormalizedActions(actions) {
  return [...actions].sort((a, b) => a.type - b.type);
}

function isClearSentinel(val) {
  if (val === null) return true;
  if (typeof val !== 'string') return false;
  const norm = normalizeToken(val);
  return norm === '' || ['none', 'aucun', 'aucune', 'off', 'false', 'remove', 'retirer'].includes(norm);
}

function buildActionsPayload({
  triggerType,
  args = {},
  existingActions = null,
  isEdit = false,
  resolveAlertChannel,
}) {
  const allowedTypes = new Set(getAllowedActionTypesForTrigger(triggerType));
  const prevNormalized = sortNormalizedActions(
    (Array.isArray(existingActions) ? existingActions : [])
      .map(normalizeActionForApi)
      .filter(Boolean)
  );

  // 1. Mode tableau structure `actions`
  if (args.actions !== undefined) {
    if (!Array.isArray(args.actions) || args.actions.length === 0) {
      return {
        ok: false,
        error: 'Le parametre "actions" doit etre un tableau non vide d actions AutoMod.',
      };
    }

    const built = [];
    const seenTypes = new Set();

    for (const rawEntry of args.actions) {
      if (!rawEntry || typeof rawEntry !== 'object') {
        return { ok: false, error: 'Chaque entree de "actions" doit etre un objet {type, ...}.' };
      }
      const typeRes = resolveActionType(rawEntry.type);
      if (!typeRes.ok) return typeRes;

      if (!allowedTypes.has(typeRes.type)) {
        return {
          ok: false,
          error:
            'Action "' +
            typeRes.label +
            '" non supportee pour le declencheur ' +
            getTriggerTypeLabel(triggerType) +
            '.',
        };
      }
      if (seenTypes.has(typeRes.type)) {
        return {
          ok: false,
          error: 'Action en double dans "actions" : ' + typeRes.label + '.',
        };
      }
      seenTypes.add(typeRes.type);

      const meta = rawEntry.metadata && typeof rawEntry.metadata === 'object' ? rawEntry.metadata : {};

      if (typeRes.type === AutoModerationActionType.SendAlertMessage) {
        const rawChan =
          rawEntry.channel ??
          rawEntry.channel_id ??
          rawEntry.channelId ??
          meta.channel ??
          meta.channelId ??
          meta.channel_id;
        if (!rawChan || String(rawChan).trim() === '') {
          return {
            ok: false,
            error: 'L action send_alert_message necessite un salon cible ("channel").',
          };
        }
        const resolved = resolveAlertChannel(rawChan);
        if (!resolved.ok) return resolved;
        built.push({
          type: typeRes.type,
          metadata: { channel: resolved.channelId },
        });
      } else if (typeRes.type === AutoModerationActionType.Timeout) {
        const rawDur =
          rawEntry.duration_seconds ??
          rawEntry.durationSeconds ??
          meta.durationSeconds ??
          meta.duration_seconds;
        const dur = Number(rawDur);
        if (!Number.isInteger(dur) || dur < MIN_TIMEOUT_SECONDS || dur > MAX_TIMEOUT_SECONDS) {
          return {
            ok: false,
            error: `La duree Timeout ("duration_seconds") doit etre un entier entre ${MIN_TIMEOUT_SECONDS} et ${MAX_TIMEOUT_SECONDS} secondes (28 jours).`,
          };
        }
        built.push({
          type: typeRes.type,
          metadata: { durationSeconds: dur },
        });
      } else {
        const rawMsg =
          rawEntry.custom_message ??
          rawEntry.customMessage ??
          meta.customMessage ??
          meta.custom_message;
        const cleanMsg =
          rawMsg !== undefined && rawMsg !== null ? String(rawMsg).trim() : '';
        if (cleanMsg.length > MAX_CUSTOM_MESSAGE_LEN) {
          return {
            ok: false,
            error: `Le message personnalise ("custom_message") depasse ${MAX_CUSTOM_MESSAGE_LEN} caracteres.`,
          };
        }
        built.push(
          cleanMsg
            ? { type: typeRes.type, metadata: { customMessage: cleanMsg } }
            : { type: typeRes.type }
        );
      }
    }

    const sorted = sortNormalizedActions(built);
    return {
      ok: true,
      actions: sorted,
      changed: isEdit ? !shallowJsonEqual(prevNormalized, sorted) : true,
    };
  }

  // 2. Mode parametres a plat
  const hasBlockMsg = args.block_message !== undefined;
  const hasCustomMsg = args.custom_message !== undefined;
  const hasBlockMember = args.block_member_interaction !== undefined;
  const hasAlertChan = args.alert_channel !== undefined;
  const hasTimeout = args.timeout_seconds !== undefined;
  const hasAnyFlat = hasBlockMsg || hasCustomMsg || hasBlockMember || hasAlertChan || hasTimeout;

  const isMemberProfile = triggerType === AutoModerationRuleTriggerType.MemberProfile;
  const primaryBlockType = isMemberProfile
    ? AutoModerationActionType.BlockMemberInteraction
    : AutoModerationActionType.BlockMessage;

  if (!isEdit && !hasAnyFlat) {
    return {
      ok: true,
      actions: [{ type: primaryBlockType }],
      changed: true,
    };
  }

  const actionMap = new Map();
  if (isEdit) {
    for (const a of prevNormalized) {
      actionMap.set(a.type, a);
    }
  }

  if (hasBlockMsg) {
    const val = parseOptionalBoolean(args.block_message);
    if (val === undefined) {
      return { ok: false, error: 'Parametre "block_message" invalide (true ou false attendu).' };
    }
    if (val) {
      if (!allowedTypes.has(AutoModerationActionType.BlockMessage)) {
        return {
          ok: false,
          error:
            'L action block_message n est pas disponible pour ' +
            getTriggerTypeLabel(triggerType) +
            ' (utilise block_member_interaction pour member_profile).',
        };
      }
      if (!actionMap.has(AutoModerationActionType.BlockMessage)) {
        actionMap.set(AutoModerationActionType.BlockMessage, {
          type: AutoModerationActionType.BlockMessage,
        });
      }
    } else {
      actionMap.delete(AutoModerationActionType.BlockMessage);
    }
  }

  if (hasBlockMember) {
    const val = parseOptionalBoolean(args.block_member_interaction);
    if (val === undefined) {
      return {
        ok: false,
        error: 'Parametre "block_member_interaction" invalide (true ou false attendu).',
      };
    }
    if (val) {
      if (!allowedTypes.has(AutoModerationActionType.BlockMemberInteraction)) {
        return {
          ok: false,
          error:
            'L action block_member_interaction est reservee au declencheur member_profile.',
        };
      }
      if (!actionMap.has(AutoModerationActionType.BlockMemberInteraction)) {
        actionMap.set(AutoModerationActionType.BlockMemberInteraction, {
          type: AutoModerationActionType.BlockMemberInteraction,
        });
      }
    } else {
      actionMap.delete(AutoModerationActionType.BlockMemberInteraction);
    }
  }

  if (hasCustomMsg) {
    if (args.custom_message === null || String(args.custom_message).trim() === '') {
      const cur = actionMap.get(primaryBlockType);
      if (cur) {
        actionMap.set(primaryBlockType, { type: primaryBlockType });
      }
    } else {
      const msg = String(args.custom_message).trim();
      if (msg.length > MAX_CUSTOM_MESSAGE_LEN) {
        return {
          ok: false,
          error: `Le message personnalise ("custom_message") depasse ${MAX_CUSTOM_MESSAGE_LEN} caracteres.`,
        };
      }
      const primaryExplicitFalse = isMemberProfile
        ? parseOptionalBoolean(args.block_member_interaction) === false
        : parseOptionalBoolean(args.block_message) === false;
      if (!primaryExplicitFalse) {
        actionMap.set(primaryBlockType, {
          type: primaryBlockType,
          metadata: { customMessage: msg },
        });
      }
    }
  }

  if (hasAlertChan) {
    if (isClearSentinel(args.alert_channel)) {
      actionMap.delete(AutoModerationActionType.SendAlertMessage);
    } else {
      if (!allowedTypes.has(AutoModerationActionType.SendAlertMessage)) {
        return {
          ok: false,
          error:
            'L action send_alert_message n est pas supportee pour ' +
            getTriggerTypeLabel(triggerType) +
            '.',
        };
      }
      const resolved = resolveAlertChannel(args.alert_channel);
      if (!resolved.ok) return resolved;
      actionMap.set(AutoModerationActionType.SendAlertMessage, {
        type: AutoModerationActionType.SendAlertMessage,
        metadata: { channel: resolved.channelId },
      });
    }
  }

  if (hasTimeout) {
    const rawT = args.timeout_seconds;
    if (rawT === 0 || isClearSentinel(rawT)) {
      actionMap.delete(AutoModerationActionType.Timeout);
    } else {
      if (!allowedTypes.has(AutoModerationActionType.Timeout)) {
        return {
          ok: false,
          error:
            'L action Timeout (exclusion temporaire) est autorisee uniquement sur keyword et mention_spam.',
        };
      }
      const dur = Number(rawT);
      if (!Number.isInteger(dur) || dur < MIN_TIMEOUT_SECONDS || dur > MAX_TIMEOUT_SECONDS) {
        return {
          ok: false,
          error: `La duree Timeout ("timeout_seconds") doit etre un entier entre ${MIN_TIMEOUT_SECONDS} et ${MAX_TIMEOUT_SECONDS} secondes.`,
        };
      }
      actionMap.set(AutoModerationActionType.Timeout, {
        type: AutoModerationActionType.Timeout,
        metadata: { durationSeconds: dur },
      });
    }
  }

  const nextActions = sortNormalizedActions([...actionMap.values()]);
  if (nextActions.length === 0) {
    return {
      ok: false,
      error: 'Une regle AutoMod doit conserver au moins une action active.',
    };
  }

  return {
    ok: true,
    actions: nextActions,
    changed: isEdit ? !shallowJsonEqual(prevNormalized, nextActions) : true,
  };
}

async function fetchAutoModRules(guild) {
  if (!guild?.autoModerationRules?.fetch) {
    return [];
  }
  const fetched = await guild.autoModerationRules.fetch();
  return toIterableArray(fetched);
}

function isArchivedAutoModRule(rule) {
  return Boolean(
    rule &&
      !rule.enabled &&
      String(rule.name || '').startsWith(ARCHIVED_AUTOMOD_PREFIX)
  );
}

function stripArchivedPrefix(name) {
  const str = String(name || '');
  return str.startsWith(ARCHIVED_AUTOMOD_PREFIX)
    ? str.slice(ARCHIVED_AUTOMOD_PREFIX.length).trim() || str
    : str;
}

function pickOldestArchivedRule(rules) {
  const archived = (Array.isArray(rules) ? rules : []).filter(isArchivedAutoModRule);
  if (archived.length === 0) return null;
  archived.sort((a, b) => {
    const aId = String(a?.id || '');
    const bId = String(b?.id || '');
    if (/^\d+$/.test(aId) && /^\d+$/.test(bId)) {
      const diff = BigInt(aId) - BigInt(bId);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    }
    return aId.localeCompare(bId);
  });
  return archived[0];
}

function findAutoModRule(rules, query) {
  const clean = String(query || '').trim();
  const list = Array.isArray(rules) ? rules : toIterableArray(rules);
  if (!clean || list.length === 0) {
    return { found: null, ambiguous: false };
  }

  const id = extractSnowflakeId(clean);
  if (id) {
    const byId = list.find((r) => String(r.id || '') === id) || null;
    return { found: byId, ambiguous: false };
  }

  const lower = clean.toLowerCase();
  const exactCase = list.filter((r) => String(r.name || '').toLowerCase() === lower);
  if (exactCase.length === 1) return { found: exactCase[0], ambiguous: false };
  if (exactCase.length > 1) return { found: null, ambiguous: true };

  const norm = normalizeKey(clean);
  const exactNorm = list.filter((r) => normalizeKey(r.name) === norm);
  if (exactNorm.length === 1) return { found: exactNorm[0], ambiguous: false };
  if (exactNorm.length > 1) return { found: null, ambiguous: true };

  const exactStripped = list.filter(
    (r) => normalizeKey(stripArchivedPrefix(r.name)) === norm
  );
  if (exactStripped.length === 1) return { found: exactStripped[0], ambiguous: false };
  if (exactStripped.length > 1) return { found: null, ambiguous: true };

  const partial = list.filter((r) => {
    const n1 = normalizeKey(r.name);
    const n2 = normalizeKey(stripArchivedPrefix(r.name));
    return n1.includes(norm) || n2.includes(norm);
  });
  if (partial.length === 1) return { found: partial[0], ambiguous: false };
  if (partial.length > 1) return { found: null, ambiguous: true };

  return { found: null, ambiguous: false };
}

function serializeAutoModRuleSnapshot(rule) {
  if (!rule) return null;
  const triggerType = rule.triggerType ?? rule.trigger_type;
  const eventType = rule.eventType ?? rule.event_type ?? getEventTypeForTrigger(triggerType);
  const rawMeta = rule.triggerMetadata ?? rule.trigger_metadata;
  const triggerMetadata = sanitizeTriggerMetadataForApi(triggerType, rawMeta);
  const actions = (Array.isArray(rule.actions) ? rule.actions : [])
    .map(normalizeActionForApi)
    .filter(Boolean);
  const exemptRoles = extractIdList(rule.exemptRoles ?? rule.exempt_roles);
  const exemptChannels = extractIdList(rule.exemptChannels ?? rule.exempt_channels);

  return {
    ...(rule.id ? { id: String(rule.id) } : {}),
    name: String(rule.name || ''),
    eventType,
    triggerType,
    ...(triggerMetadata !== undefined ? { triggerMetadata } : {}),
    actions,
    enabled: Boolean(rule.enabled),
    exemptRoles,
    exemptChannels,
  };
}

function sanitizeAutoModExportFilename(ruleName, now = new Date()) {
  const baseName = stripArchivedPrefix(ruleName || 'regle');
  const slug =
    String(baseName)
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'regle';

  const d = now instanceof Date ? now : new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    d.getUTCFullYear() +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    '-' +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes());

  return `automod-archive-${slug}-${stamp}.md`;
}

function formatTriggerDetailsLines(triggerType, meta) {
  if (triggerType === AutoModerationRuleTriggerType.Spam) {
    return ['- Detection automatique du spam de messages Discord (aucun parametre supplementaire).'];
  }
  const lines = [];
  if (
    triggerType === AutoModerationRuleTriggerType.Keyword ||
    triggerType === AutoModerationRuleTriggerType.MemberProfile
  ) {
    const kws = meta?.keywordFilter || [];
    const rxs = meta?.regexPatterns || [];
    const allow = meta?.allowList || [];
    lines.push(
      `- **Mots-cles (${kws.length})** : ${kws.length ? kws.map((k) => '`' + k + '`').join(', ') : '*(aucun)*'}`
    );
    lines.push(
      `- **Expressions regulieres (${rxs.length})** : ${rxs.length ? rxs.map((r) => '`' + r + '`').join(', ') : '*(aucune)*'}`
    );
    lines.push(
      `- **Exceptions allow_list (${allow.length})** : ${allow.length ? allow.map((a) => '`' + a + '`').join(', ') : '*(aucune)*'}`
    );
  } else if (triggerType === AutoModerationRuleTriggerType.KeywordPreset) {
    const presets = (meta?.presets || []).map(getPresetLabel);
    const allow = meta?.allowList || [];
    lines.push(`- **Listes predefinies** : ${presets.length ? presets.join(', ') : '*(aucune)*'}`);
    lines.push(
      `- **Exceptions allow_list (${allow.length})** : ${allow.length ? allow.map((a) => '`' + a + '`').join(', ') : '*(aucune)*'}`
    );
  } else if (triggerType === AutoModerationRuleTriggerType.MentionSpam) {
    lines.push(`- **Limite de mentions par message** : \`${meta?.mentionTotalLimit ?? '?'}\``);
    lines.push(
      `- **Protection raid de mentions** : ${meta?.mentionRaidProtectionEnabled ? 'Activee' : 'Desactivee'}`
    );
  }
  return lines;
}

function buildArchivedAutoModRuleExportMarkdown(
  guild,
  rule,
  { reason = null, actorId = null, replacementRuleName = null, now = new Date() } = {}
) {
  const snap = serializeAutoModRuleSnapshot(rule);
  const originalName = stripArchivedPrefix(snap.name);
  const d = now instanceof Date ? now : new Date(now);
  const isoDate = Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();

  const importArgs = {
    name: originalName.slice(0, MAX_RULE_NAME_LEN),
    trigger_type: getTriggerTypeKey(snap.triggerType),
    enabled: false,
  };

  if (
    snap.triggerType === AutoModerationRuleTriggerType.Keyword ||
    snap.triggerType === AutoModerationRuleTriggerType.MemberProfile
  ) {
    if (snap.triggerMetadata?.keywordFilter?.length) {
      importArgs.keywords = [...snap.triggerMetadata.keywordFilter];
    }
    if (snap.triggerMetadata?.regexPatterns?.length) {
      importArgs.regex_patterns = [...snap.triggerMetadata.regexPatterns];
    }
    if (snap.triggerMetadata?.allowList?.length) {
      importArgs.allow_list = [...snap.triggerMetadata.allowList];
    }
  } else if (snap.triggerType === AutoModerationRuleTriggerType.KeywordPreset) {
    if (snap.triggerMetadata?.presets?.length) {
      importArgs.presets = snap.triggerMetadata.presets.map(getPresetKey);
    }
    if (snap.triggerMetadata?.allowList?.length) {
      importArgs.allow_list = [...snap.triggerMetadata.allowList];
    }
  } else if (snap.triggerType === AutoModerationRuleTriggerType.MentionSpam) {
    if (snap.triggerMetadata?.mentionTotalLimit !== null && snap.triggerMetadata?.mentionTotalLimit !== undefined) {
      importArgs.mention_total_limit = snap.triggerMetadata.mentionTotalLimit;
    }
    importArgs.mention_raid_protection = Boolean(snap.triggerMetadata?.mentionRaidProtectionEnabled);
  }

  importArgs.actions = snap.actions.map((a) => {
    const entry = { type: getActionTypeKey(a.type) };
    if (a.type === AutoModerationActionType.SendAlertMessage && a.metadata?.channel) {
      entry.channel = a.metadata.channel;
    } else if (a.type === AutoModerationActionType.Timeout && a.metadata?.durationSeconds) {
      entry.duration_seconds = a.metadata.durationSeconds;
    } else if (a.metadata?.customMessage) {
      entry.custom_message = a.metadata.customMessage;
    }
    return entry;
  });

  if (snap.exemptRoles.length > 0) {
    importArgs.exempt_roles = [...snap.exemptRoles];
  }
  if (snap.exemptChannels.length > 0) {
    importArgs.exempt_channels = [...snap.exemptChannels];
  }

  const importScript = {
    summary: `Restaurer la regle AutoMod "${originalName}"`,
    steps: [
      {
        tool: 'create_automod_rule',
        args: importArgs,
      },
    ],
  };

  const lines = [];
  lines.push(`# Sauvegarde AutoMod — ${originalName}`);
  lines.push('');
  lines.push(
    '> Regle AutoMod archivee exportee automatiquement dans les logs avant suppression pour liberer un emplacement de quota Discord.'
  );
  lines.push('');
  lines.push('## Informations generales');
  lines.push('');
  lines.push('| Champ | Valeur |');
  lines.push('| --- | --- |');
  lines.push(`| Serveur | ${guild?.name || 'Inconnu'} (\`${guild?.id || '?'}\`) |`);
  lines.push(`| Nom archive | ${snap.name} |`);
  lines.push(`| Nom d origine | ${originalName} |`);
  lines.push(`| ID regle | \`${snap.id || 'inconnu'}\` |`);
  lines.push(`| Declencheur | ${getTriggerTypeLabel(snap.triggerType)} |`);
  lines.push(`| Evenement | ${getEventTypeLabel(snap.eventType)} |`);
  lines.push(`| Statut lors de l export | ${snap.enabled ? 'Active' : 'Desactivee (archivee)'} |`);
  lines.push(`| Date d export (UTC) | \`${isoDate}\` |`);
  if (replacementRuleName) {
    lines.push(`| Nouvelle regle creee | ${replacementRuleName} |`);
  }
  if (actorId) {
    lines.push(`| Demandeur | \`${actorId}\` |`);
  }
  if (reason) {
    lines.push(`| Motif | ${reason} |`);
  }
  lines.push('');
  lines.push('## Declencheur & filtres');
  lines.push('');
  lines.push(...formatTriggerDetailsLines(snap.triggerType, snap.triggerMetadata));
  lines.push('');
  lines.push('## Actions configurees');
  lines.push('');
  if (snap.actions.length === 0) {
    lines.push('*(Aucune action)*');
  } else {
    for (const a of snap.actions) {
      if (a.type === AutoModerationActionType.SendAlertMessage) {
        const ch = a.metadata?.channel ? guild?.channels?.cache?.get?.(a.metadata.channel) : null;
        lines.push(
          `- **${getActionTypeLabel(a.type)}** : ${ch ? `#${ch.name} (\`${ch.id}\`)` : `\`${a.metadata?.channel || '?'}\``}`
        );
      } else if (a.type === AutoModerationActionType.Timeout) {
        lines.push(`- **${getActionTypeLabel(a.type)}** : \`${a.metadata?.durationSeconds || '?'}s\``);
      } else {
        const custom = a.metadata?.customMessage ? ` — Message : "${a.metadata.customMessage}"` : '';
        lines.push(`- **${getActionTypeLabel(a.type)}**${custom}`);
      }
    }
  }
  lines.push('');
  lines.push('## Exemptions');
  lines.push('');
  const roleLabels = snap.exemptRoles.map((rId) => {
    const r = guild?.roles?.cache?.get?.(rId);
    return r ? `${r.name} (\`${r.id}\`)` : `\`${rId}\``;
  });
  const chanLabels = snap.exemptChannels.map((cId) => {
    const c = guild?.channels?.cache?.get?.(cId);
    return c ? `#${c.name} (\`${c.id}\`)` : `\`${cId}\``;
  });
  lines.push(`- **Roles exemptes (${roleLabels.length})** : ${roleLabels.length ? roleLabels.join(', ') : '*(aucun)*'}`);
  lines.push(`- **Salons exemptes (${chanLabels.length})** : ${chanLabels.length ? chanLabels.join(', ') : '*(aucun)*'}`);
  lines.push('');
  lines.push('## Restauration rapide (JSON pour /import)');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(importScript, null, 2));
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}

async function findAutoModReferences(guild, { channelId = null, roleId = null } = {}) {
  if (!guild || (!channelId && !roleId)) return [];
  if (typeof guild.autoModerationRules?.fetch !== 'function') return [];

  const me = guild.members?.me;
  if (
    me &&
    !me.permissions?.has?.(PermissionsBitField.Flags.Administrator) &&
    !me.permissions?.has?.(PermissionsBitField.Flags.ManageGuild)
  ) {
    return [];
  }

  let rules;
  try {
    rules = await fetchAutoModRules(guild);
  } catch {
    return [];
  }

  const refs = [];
  for (const rule of rules) {
    const snap = serializeAutoModRuleSnapshot(rule);
    if (!snap) continue;
    if (channelId) {
      const isAlert = snap.actions.some(
        (a) => a.type === AutoModerationActionType.SendAlertMessage && a.metadata?.channel === channelId
      );
      if (isAlert) {
        refs.push(`regle AutoMod "${snap.name}" (salon d alerte)`);
      }
      if (snap.exemptChannels.includes(channelId)) {
        refs.push(`regle AutoMod "${snap.name}" (salon exempte)`);
      }
    }
    if (roleId && snap.exemptRoles.includes(roleId)) {
      refs.push(`regle AutoMod "${snap.name}" (role exempte)`);
    }
  }
  return [...new Set(refs)];
}

function formatCompactTriggerSummary(snap) {
  const meta = snap.triggerMetadata || {};
  if (snap.triggerType === AutoModerationRuleTriggerType.Spam) {
    return 'anti-spam Discord';
  }
  if (
    snap.triggerType === AutoModerationRuleTriggerType.Keyword ||
    snap.triggerType === AutoModerationRuleTriggerType.MemberProfile
  ) {
    const parts = [];
    if (meta.keywordFilter?.length) parts.push(`${meta.keywordFilter.length} mot(s)-cle(s)`);
    if (meta.regexPatterns?.length) parts.push(`${meta.regexPatterns.length} regex`);
    if (meta.allowList?.length) parts.push(`${meta.allowList.length} exception(s)`);
    return parts.join(', ') || 'aucun filtre';
  }
  if (snap.triggerType === AutoModerationRuleTriggerType.KeywordPreset) {
    const pNames = (meta.presets || []).map(getPresetKey);
    return `presets: ${pNames.join(', ') || 'aucun'}${meta.allowList?.length ? `, ${meta.allowList.length} exception(s)` : ''}`;
  }
  if (snap.triggerType === AutoModerationRuleTriggerType.MentionSpam) {
    return `max ${meta.mentionTotalLimit ?? '?'} mentions${meta.mentionRaidProtectionEnabled ? ', anti-raid mentions' : ''}`;
  }
  return '';
}

function formatAutoModRulesSummary(
  guild,
  rules,
  { member = null, canMemberViewChannel = null } = {}
) {
  const list = Array.isArray(rules) ? rules : toIterableArray(rules);
  const lines = [`Regles AutoMod du serveur "${guild.name}" (${list.length}) :`];

  if (list.length === 0) {
    lines.push('(aucune regle AutoMod configuree)');
    return lines.join('\n');
  }

  for (const rawRule of list) {
    const snap = serializeAutoModRuleSnapshot(rawRule);
    const statusLabel = snap.enabled
      ? 'Active'
      : isArchivedAutoModRule(rawRule)
        ? 'Archivee'
        : 'Desactivee';

    const actionLabels = snap.actions.map((a) => {
      if (a.type === AutoModerationActionType.SendAlertMessage && a.metadata?.channel) {
        const ch = guild.channels?.cache?.get?.(a.metadata.channel);
        if (ch) {
          const visible =
            typeof canMemberViewChannel === 'function'
              ? canMemberViewChannel(ch, member, guild)
              : true;
          return visible ? `Alerte (#${ch.name})` : 'Alerte (salon prive)';
        }
        return 'Alerte';
      }
      if (a.type === AutoModerationActionType.Timeout && a.metadata?.durationSeconds) {
        return `Timeout (${a.metadata.durationSeconds}s)`;
      }
      return getActionTypeLabel(a.type);
    });

    const trigDesc = formatCompactTriggerSummary(snap);
    const exParts = [];
    if (snap.exemptRoles.length > 0) exParts.push(`${snap.exemptRoles.length} role(s)`);
    if (snap.exemptChannels.length > 0) {
      let visibleCount = 0;
      let hiddenCount = 0;
      for (const chId of snap.exemptChannels) {
        const ch = guild.channels?.cache?.get?.(chId);
        if (ch && typeof canMemberViewChannel === 'function' && !canMemberViewChannel(ch, member, guild)) {
          hiddenCount += 1;
        } else {
          visibleCount += 1;
        }
      }
      exParts.push(
        hiddenCount > 0
          ? `${visibleCount} salon(s) (+${hiddenCount} masque(s))`
          : `${visibleCount} salon(s)`
      );
    }

    lines.push(
      `- "${snap.name}" (id: ${snap.id || '?'}, ${statusLabel}, ${getTriggerTypeLabel(snap.triggerType)}${trigDesc ? ', ' + trigDesc : ''})` +
        ` | Actions: ${actionLabels.join(', ') || 'aucune'}` +
        (exParts.length ? ` | Exemptions: ${exParts.join(', ')}` : '')
    );
  }

  const quotaParts = TRIGGER_DEFINITIONS.map((def) => {
    const count = list.filter((r) => (r.triggerType ?? r.trigger_type) === def.type).length;
    const max = AUTOMOD_TRIGGER_QUOTAS[def.type];
    return `${def.key}: ${count}/${max}`;
  });
  lines.push(`Quotas Discord : ${quotaParts.join(' | ')}`);

  return lines.join('\n');
}

module.exports = {
  ARCHIVED_AUTOMOD_PREFIX,
  MAX_RULE_NAME_LEN,
  MAX_KEYWORD_FILTER,
  MAX_KEYWORD_LEN,
  MAX_REGEX_PATTERNS,
  MAX_REGEX_LEN,
  MAX_ALLOW_LIST_KEYWORD,
  MAX_ALLOW_LIST_PRESET,
  MAX_ALLOW_LIST_LEN,
  MIN_MENTION_LIMIT,
  MAX_MENTION_LIMIT,
  MAX_CUSTOM_MESSAGE_LEN,
  MIN_TIMEOUT_SECONDS,
  MAX_TIMEOUT_SECONDS,
  MAX_EXEMPT_ROLES,
  MAX_EXEMPT_CHANNELS,
  AUTOMOD_TRIGGER_QUOTAS,
  AUTOMOD_ALERT_CHANNEL_TYPES,
  AUTOMOD_EXEMPT_CHANNEL_TYPES,
  TRIGGER_DEFINITIONS,
  PRESET_DEFINITIONS,
  ACTION_DEFINITIONS,
  toIterableArray,
  extractIdList,
  canMemberManageAutoMod,
  resolveTriggerType,
  getTriggerTypeLabel,
  getTriggerTypeKey,
  getEventTypeForTrigger,
  getEventTypeLabel,
  resolveKeywordPresets,
  getPresetLabel,
  getPresetKey,
  resolveActionType,
  getActionTypeLabel,
  getActionTypeKey,
  getAllowedActionTypesForTrigger,
  parseStringList,
  applyIncrementalList,
  sanitizeTriggerMetadataForApi,
  buildTriggerMetadata,
  buildActionsPayload,
  fetchAutoModRules,
  isArchivedAutoModRule,
  stripArchivedPrefix,
  pickOldestArchivedRule,
  findAutoModRule,
  serializeAutoModRuleSnapshot,
  sanitizeAutoModExportFilename,
  buildArchivedAutoModRuleExportMarkdown,
  findAutoModReferences,
  formatCompactTriggerSummary,
  formatAutoModRulesSummary,
};
