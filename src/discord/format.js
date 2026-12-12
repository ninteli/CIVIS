const {
  COLORS,
  buildV2Card,
  buildV2Message,
} = require('./ui-v2');

const SAFE_ALLOWED_MENTIONS = {
  parse: [],
  repliedUser: true,
};

function sanitizePublicError(
  _err,
  fallback = 'Une erreur interne est survenue. Reessaie dans quelques instants.'
) {
  if (_err && typeof _err.publicMessage === 'string' && _err.publicMessage.trim()) {
    return _err.publicMessage.trim();
  }
  return String(fallback || 'Une erreur interne est survenue. Reessaie dans quelques instants.');
}

const NOTICE_STYLES = {
  primary: { color: COLORS.PRIMARY, emoji: '🦊' },
  success: { color: COLORS.SUCCESS, emoji: '✅' },
  warning: { color: COLORS.WARNING, emoji: '⚠️' },
  error: { color: COLORS.DANGER, emoji: '❌' },
  danger: { color: COLORS.DANGER, emoji: '❌' },
  info: { color: COLORS.INFO, emoji: 'ℹ️' },
  accent: { color: COLORS.ACCENT, emoji: '✨' },
  neutral: { color: COLORS.NEUTRAL, emoji: '📋' },
};

function buildActionPrefix(toolName, toolArgs) {
  if (!toolName) return '';
  let detail = '';
  if (toolArgs && typeof toolArgs === 'object') {
    if (
      toolName === 'set_channel_permissions' &&
      (toolArgs.target_type === 'category' || (!toolArgs.channel && toolArgs.category))
    ) {
      detail = ' -> categorie "' + (toolArgs.channel || toolArgs.category) + '"';
    } else if (toolArgs.event) {
      const nextTitle = toolArgs.title || toolArgs.new_title || toolArgs.name;
      detail =
        ' -> evenement "' +
        toolArgs.event +
        '"' +
        (nextTitle ? ' -> "' + nextTitle + '"' : '');
    } else if (toolArgs.name) detail = ' -> ' + toolArgs.name;
    else if (toolArgs.query) detail = ' -> "' + toolArgs.query + '"';
    else if (toolArgs.channel) detail = ' -> #' + toolArgs.channel;
    else if (toolArgs.role) detail = ' -> @' + toolArgs.role;
    else if (toolArgs.user) detail = ' -> @' + toolArgs.user;
    else if (toolArgs.rule) detail = ' -> regle "' + toolArgs.rule + '"';
    else if (toolArgs.title && toolArgs.prompt) {
      detail = ' -> "' + toolArgs.prompt + '" (' + (toolArgs.action || 'maj') + ': "' + toolArgs.title + '")';
    } else if (toolArgs.title) detail = ' -> "' + toolArgs.title + '"';
    else if (toolArgs.prompt) {
      detail = ' -> "' + toolArgs.prompt + '"' + (toolArgs.action ? ' (' + toolArgs.action + ')' : '');
    } else if (toolArgs.action) detail = ' -> ' + toolArgs.action;
    else if (toolArgs.channels_action) detail = ' -> ' + toolArgs.channels_action;
    else if (toolArgs.mode) detail = ' -> mode ' + toolArgs.mode;
    else if (typeof toolArgs.enabled === 'boolean') {
      detail = ' -> ' + (toolArgs.enabled ? 'activer' : 'desactiver');
    }
  }
  return '-# Action : ' + toolName + detail + '\n';
}

function formatActionPill(toolName, toolArgs) {
  if (!toolName) return '';
  let detail = '';
  if (toolArgs && typeof toolArgs === 'object') {
    if (
      toolName === 'set_channel_permissions' &&
      (toolArgs.target_type === 'category' || (!toolArgs.channel && toolArgs.category))
    ) {
      detail = ' → categorie "' + (toolArgs.channel || toolArgs.category) + '"';
    } else if (toolArgs.event) {
      const nextTitle = toolArgs.title || toolArgs.new_title || toolArgs.name;
      detail =
        ' → evenement **"' +
        toolArgs.event +
        '"**' +
        (nextTitle ? ' → **"' + nextTitle + '"**' : '');
    } else if (toolArgs.name) detail = ' → **' + toolArgs.name + '**';
    else if (toolArgs.query) detail = ' → `"' + toolArgs.query + '"`';
    else if (toolArgs.channel) detail = ' → **#' + toolArgs.channel + '**';
    else if (toolArgs.role) detail = ' → **@' + toolArgs.role + '**';
    else if (toolArgs.user) detail = ' → **@' + toolArgs.user + '**';
    else if (toolArgs.rule) detail = ' → regle **"' + toolArgs.rule + '"**';
    else if (toolArgs.title && toolArgs.prompt) {
      detail = ' → **"' + toolArgs.prompt + '"** (' + (toolArgs.action || 'maj') + ' : **' + toolArgs.title + '**)';
    } else if (toolArgs.title) detail = ' → **"' + toolArgs.title + '"**';
    else if (toolArgs.prompt) {
      detail = ' → **"' + toolArgs.prompt + '"**' + (toolArgs.action ? ' (' + toolArgs.action + ')' : '');
    } else if (toolArgs.action) detail = ' → `' + toolArgs.action + '`';
    else if (toolArgs.channels_action) detail = ' → `' + toolArgs.channels_action + '`';
    else if (toolArgs.mode) detail = ' → mode `' + toolArgs.mode + '`';
    else if (typeof toolArgs.enabled === 'boolean') {
      detail = ' → ' + (toolArgs.enabled ? 'activer' : 'desactiver');
    }
  }
  return '🛠️ **Outil** : `' + toolName + '`' + detail;
}

function buildFallbackNotice(stats) {
  if (stats && stats.source === 'local_fallback') {
    const reason = stats.fallbackReason || 'API indisponible';
    const cascadeSuffix =
      Array.isArray(stats.cascadePath) && stats.cascadePath.length > 1
        ? ' — cascade tentée : ' + stats.cascadePath.map((m) => '`' + m + '`').join(' → ')
        : '';
    if (stats.fallbackProvider) {
      return (
        '\n-# Réponse via le modèle local (API ' +
        stats.fallbackProvider +
        ' : ' +
        reason +
        cascadeSuffix +
        ')'
      );
    }
    return '\n-# Réponse via le modèle local (' + reason + cascadeSuffix + ')';
  }
  if (stats && stats.source === 'api' && stats.cascade && stats.cascade.fromModel && stats.cascade.toModel) {
    const chain =
      Array.isArray(stats.cascade.path) && stats.cascade.path.length >= 2
        ? stats.cascade.path.map((m) => '`' + m + '`').join(' → ')
        : '`' + stats.cascade.fromModel + '` → `' + stats.cascade.toModel + '`';
    const reason = stats.cascade.reason || "impossible d'utiliser le modèle API par fort usage";
    return '\n-# ⚠️ Cascade Gemini : ' + chain + ' (' + reason + ')';
  }
  return '';
}

function composeDiscordReply(prefix, content, notice, maxLength = 2000) {
  const p = String(prefix || '');
  const c = String(content || '');
  const n = String(notice || '');
  if (p.length + c.length + n.length <= maxLength) {
    return p + c + n;
  }
  const available = maxLength - p.length - n.length;
  if (available <= 0) {
    return (p + n).slice(0, maxLength);
  }
  const truncated =
    available > 3 ? c.slice(0, available - 3) + '...' : c.slice(0, available);
  return p + truncated + n;
}

function formatSourceLabelForDebug(stats) {
  if (stats?.source === 'api') {
    if (stats.cascade?.fromModel) {
      return 'API (' + (stats.provider || 'externe') + ' — cascade depuis ' + stats.cascade.fromModel + ')';
    }
    return 'API (' + (stats.provider || 'externe') + ')';
  }
  if (stats?.source === 'local_fallback') {
    return (
      'IA locale (bascule depuis ' +
      stats.fallbackProvider +
      ' : ' +
      stats.fallbackReason +
      ')'
    );
  }
  return 'IA locale gratuite';
}

function buildDebugEmbed(reply, stats, question, usedTool = null, actionRows = []) {
  const modelName = stats?.model ? String(stats.model).split('/').pop() : '-';
  const speedText = stats?.tokensPerSecond ? stats.tokensPerSecond.toFixed(2) + ' tok/s' : '-';
  const promptTok = stats?.promptTokens ?? '?';
  const genTok = stats?.completionTokens ?? '?';
  const extraTokParts = [];
  if (Number.isFinite(stats?.thoughtTokens)) {
    extraTokParts.push(`think \`${stats.thoughtTokens}\``);
  }
  if (Number.isFinite(stats?.cachedTokens) && stats.cachedTokens > 0) {
    extraTokParts.push(`cache \`${stats.cachedTokens}\``);
  }
  const extraTokSuffix = extraTokParts.length > 0 ? ' | ' + extraTokParts.join(' | ') : '';
  const telemetry = [
    `⏱️ **Temps** : \`${stats?.elapsedMs || 0} ms\`  •  ⚡ **Vitesse** : \`${speedText}\``,
    `🧮 **Tokens** : prompt \`${promptTok}\` | gen \`${genTok}\`${extraTokSuffix}`,
    `🤖 **Modèle** : \`${modelName}\`  •  🔌 **Source** : ${formatSourceLabelForDebug(stats)}`,
  ];
  if (usedTool) {
    telemetry.push(`🛠️ **Outil** : \`${usedTool}\``);
  }

  const q = String(question || '').trim();
  const footer = q
    ? '💬 Question : ' + (q.length > 100 ? q.slice(0, 97) + '...' : q)
    : null;
  const fallbackLine = buildFallbackNotice(stats).trim();

  return buildV2Card({
    color: COLORS.ACCENT,
    title: '🧪 CIVIS — Mode Debug',
    sections: [String(reply || '—'), telemetry.join('\n')],
    footer,
    notice: fallbackLine || null,
    actionRows: Array.isArray(actionRows) ? actionRows : [],
  });
}

function buildNoticePayload({
  type = 'info',
  title,
  subtitle,
  description,
  sections = [],
  footer,
  notice,
  ephemeral = false,
  allowedMentions = SAFE_ALLOWED_MENTIONS,
} = {}) {
  const style = NOTICE_STYLES[type] || NOTICE_STYLES.info;
  let formattedTitle = title ? String(title).trim() : '';
  if (formattedTitle && !/\p{Extended_Pictographic}/u.test(formattedTitle.slice(0, 4))) {
    formattedTitle = `${style.emoji} ${formattedTitle}`;
  }

  const allSections = [];
  if (description !== undefined && description !== null && String(description).trim()) {
    allSections.push(String(description).trim());
  }
  if (Array.isArray(sections)) {
    for (const s of sections) {
      if (s) allSections.push(s);
    }
  }

  const card = buildV2Card({
    color: style.color,
    title: formattedTitle || undefined,
    subtitle,
    sections: allSections,
    footer,
    notice,
  });

  return buildV2Message(card, { ephemeral, allowedMentions });
}

function buildChatReplyPayload({
  content,
  usedTool,
  toolArgs,
  stats,
  question,
  isDebug = false,
  mode = 'chat',
  actionOk = true,
  ephemeral = false,
  actionRows = [],
  contextLabel = null,
} = {}) {
  const validRows = Array.isArray(actionRows) ? actionRows.filter(Boolean) : [];
  if (isDebug) {
    const card = buildDebugEmbed(content, stats, question, usedTool, validRows);
    return buildV2Message(card, { ephemeral, allowedMentions: SAFE_ALLOWED_MENTIONS });
  }

  let color = COLORS.PRIMARY;
  let title = '🦊 CIVIS';

  if (usedTool === 'search_app_directory') {
    color = COLORS.INFO;
    title = '🔎 CIVIS — App Directory Discord';
  } else if (mode === 'agent' && !usedTool) {
    color = COLORS.WARNING;
    title = '⚠️ CIVIS — Aucune action effectuée';
  } else if (mode === 'agent' && actionOk === false) {
    color = COLORS.DANGER;
    title = '❌ CIVIS — Échec de l\'action';
  } else if (mode === 'agent') {
    color = COLORS.SUCCESS;
    title = '✅ CIVIS — Action exécutée';
  }

  const subtitleParts = [];
  if (usedTool) subtitleParts.push(formatActionPill(usedTool, toolArgs));
  if (contextLabel) subtitleParts.push(`⚙️ ${contextLabel}`);
  const subtitle = subtitleParts.length > 0 ? subtitleParts.join(' • ') : null;
  const fallbackLine = buildFallbackNotice(stats).trim();

  const card = buildV2Card({
    color,
    title,
    subtitle,
    sections: [String(content || '—')],
    notice: fallbackLine || null,
    actionRows: validRows,
  });

  return buildV2Message(card, { ephemeral, allowedMentions: SAFE_ALLOWED_MENTIONS });
}

module.exports = {
  COLORS,
  SAFE_ALLOWED_MENTIONS,
  sanitizePublicError,
  buildActionPrefix,
  formatActionPill,
  buildDebugEmbed,
  buildFallbackNotice,
  composeDiscordReply,
  buildNoticePayload,
  buildChatReplyPayload,
};
