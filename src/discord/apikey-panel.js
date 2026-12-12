const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
} = require('discord.js');
const llm = require('../agent/llm');
const gemini = require('../agent/gemini');
const apiUsage = require('../agent/api-usage');
const userKeys = require('../agent/user-keys');
const rateLimit = require('../agent/rate-limit');
const {
  COLORS,
  buildV2Card,
  buildV2Message,
  formatDiscordTimestamp,
} = require('./ui-v2');
const { SAFE_ALLOWED_MENTIONS, buildNoticePayload } = require('./format');

const CUSTOM_ID_PREFIX = 'apikey:';
const CUSTOM_MODEL_SENTINEL = '__custom__';
const MAX_CACHE_ENTRIES = 200;
const CACHE_TTL_MS = 10 * 60_000;
const MAX_SELECT_OPTIONS = 25;

const detectedModelsCache = new Map();
const defaultRateLimiter = rateLimit.createRateLimiter({ cooldownMs: 5_000 });

const PROVIDER_UI_META = {
  gemini: {
    emoji: '✨',
    description: 'API native Gemini Interactions • Cascade & Thinking',
  },
  openai: {
    emoji: '🧠',
    description: 'API OpenAI (GPT-4o mini, GPT-4.1, GPT-5...)',
  },
  groq: {
    emoji: '⚡',
    description: 'Inférence ultra-rapide Groq (Llama, Qwen...)',
  },
  openrouter: {
    emoji: '🌐',
    description: 'Routeur multi-modèles OpenRouter',
  },
  mistral: {
    emoji: '🌬️',
    description: 'Modèles Mistral AI',
  },
  custom: {
    emoji: '🔧',
    description: 'Endpoint HTTPS OpenAI-compatible personnalisé',
  },
};

const OTHER_PROVIDER_PRESETS = {
  openai: [
    { id: 'gpt-4o-mini', label: 'GPT-4o mini', description: 'Rapide et économique (défaut)' },
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini', description: 'Polyvalent et précis' },
    { id: 'gpt-5-mini', label: 'GPT-5 mini', description: 'Raisonnement nouvelle génération' },
    { id: 'gpt-4o', label: 'GPT-4o', description: 'Modèle principal OpenAI' },
    { id: 'gpt-4.1', label: 'GPT-4.1', description: 'Code et tâches complexes' },
  ],
  groq: [
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', description: 'Polyvalent Groq (défaut)' },
    { id: 'llama-3.1-8b-instant', label: 'Llama 3.1 8B Instant', description: 'Ultra-rapide' },
  ],
  openrouter: [
    { id: 'openai/gpt-4o-mini', label: 'OpenAI GPT-4o mini', description: 'Rapide via OpenRouter (défaut)' },
    { id: 'google/gemini-2.5-flash', label: 'Google Gemini Flash', description: 'Via OpenRouter' },
    { id: 'anthropic/claude-3.5-haiku', label: 'Claude 3.5 Haiku', description: 'Rapide via OpenRouter' },
  ],
  mistral: [
    { id: 'mistral-small-latest', label: 'Mistral Small', description: 'Rapide et léger (défaut)' },
    { id: 'mistral-medium-latest', label: 'Mistral Medium', description: 'Équilibré' },
    { id: 'mistral-large-latest', label: 'Mistral Large', description: 'Raisonnement avancé' },
  ],
  custom: [],
};

const THINKING_LEVEL_CHOICES = [
  {
    value: 'auto',
    label: 'Auto (Recommandé)',
    description: 'Chat rapide (low/minimal) • Agent & Plan (medium)',
    emoji: '⚙️',
  },
  {
    value: 'minimal',
    label: 'Minimal (Flash-Lite)',
    description: 'Réflexion quasi nulle, latence minimale (adapté auto sur Gemini 4)',
    emoji: '💨',
  },
  {
    value: 'low',
    label: 'Low (Rapide)',
    description: 'Peu de tokens de réflexion, rapide et économique',
    emoji: '⚡',
  },
  {
    value: 'medium',
    label: 'Medium (Équilibré)',
    description: 'Bon compromis réflexion / latence pour outils et plans',
    emoji: '⚖️',
  },
  {
    value: 'high',
    label: 'High (Approfondi)',
    description: 'Raisonnement poussé (plus lent et plus coûteux en tokens)',
    emoji: '🧠',
  },
];

function clampText(text, maxLen) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  return s.length <= maxLen ? s : s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function getPresetModelsForProvider(provider) {
  if (provider === 'gemini') {
    return gemini.GEMINI_PRESET_MODELS;
  }
  return OTHER_PROVIDER_PRESETS[provider] || [];
}

function cacheDetectedModels(userId, provider, models, nowMs = Date.now()) {
  if (!userId || !provider || !Array.isArray(models) || models.length === 0) return;
  const filtered = llm.pickCandidateModels(provider, models).slice(0, 24);
  if (filtered.length === 0) return;

  for (const [k, entry] of detectedModelsCache.entries()) {
    if (!entry || entry.expiresAt <= nowMs) {
      detectedModelsCache.delete(k);
    }
  }
  while (detectedModelsCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = detectedModelsCache.keys().next().value;
    if (!oldest) break;
    detectedModelsCache.delete(oldest);
  }

  detectedModelsCache.set(`${userId}:${provider}`, {
    models: filtered,
    expiresAt: nowMs + CACHE_TTL_MS,
  });
}

function getCachedDetectedModels(userId, provider, nowMs = Date.now()) {
  if (!userId || !provider) return [];
  const key = `${userId}:${provider}`;
  const entry = detectedModelsCache.get(key);
  if (!entry) return [];
  if (entry.expiresAt <= nowMs) {
    detectedModelsCache.delete(key);
    return [];
  }
  return entry.models;
}

function clearDetectedModelsCache(userId = null) {
  if (!userId) {
    detectedModelsCache.clear();
    return;
  }
  const prefix = `${userId}:`;
  for (const key of detectedModelsCache.keys()) {
    if (key.startsWith(prefix)) {
      detectedModelsCache.delete(key);
    }
  }
}

function formatThinkingLevelLabel(level) {
  const found = THINKING_LEVEL_CHOICES.find((c) => c.value === level);
  return found ? found.label : String(level || 'auto');
}

function formatCascadePreview(modelId, enabled) {
  if (!enabled) {
    return '⛔ **Désactivée** (repli direct vers IA locale en cas d’erreur)';
  }
  const chain = gemini.buildGeminiCascadeChain(modelId);
  if (chain.length === 0) {
    return '✅ **Activée** (`' + modelId + '` est déjà le palier le plus léger → IA locale)';
  }
  const fullChain = [modelId, ...chain].map((m) => '`' + m + '`').join(' → ');
  return '✅ **Activée** : ' + fullChain + ' → IA locale';
}

function buildProviderSelectRow(activeProvider) {
  const menu = new StringSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:provider')
    .setPlaceholder('🔌 Choisir ou changer de fournisseur API...');

  for (const [id, preset] of Object.entries(userKeys.PROVIDERS)) {
    const meta = PROVIDER_UI_META[id] || { emoji: '🔌', description: preset.label };
    const opt = new StringSelectMenuOptionBuilder()
      .setLabel(clampText(preset.label, 100))
      .setValue(id)
      .setDescription(clampText(meta.description, 100))
      .setEmoji(meta.emoji)
      .setDefault(activeProvider === id);
    menu.addOptions(opt);
  }

  return new ActionRowBuilder().addComponents(menu);
}

function buildModelSelectRow(userId, status) {
  const provider = status.provider;
  const activeModel = String(status.model || '').trim();
  const presets = getPresetModelsForProvider(provider);
  const cached = getCachedDetectedModels(userId, provider);

  const optionItems = [];
  const seen = new Set();

  const pushModelOption = (id, label, description) => {
    const cleanId = String(id || '').trim();
    if (!cleanId || cleanId.length > 100 || seen.has(cleanId)) return;
    seen.add(cleanId);
    optionItems.push({
      id: cleanId,
      label: clampText(label || cleanId, 100),
      description: clampText(description || 'Modèle ' + cleanId, 100),
      isDefault: cleanId === activeModel,
    });
  };

  if (activeModel) {
    const activePreset = presets.find((p) => p.id === activeModel);
    pushModelOption(
      activeModel,
      activePreset ? `${activePreset.label} (actif)` : `${activeModel} (actif)`,
      activePreset ? activePreset.description : 'Modèle actuellement configuré'
    );
  }

  for (const preset of presets) {
    pushModelOption(preset.id, preset.label, preset.description);
  }

  for (const detected of cached) {
    pushModelOption(detected, detected, 'Modèle détecté sur ton compte API');
  }

  const maxModelSlots = MAX_SELECT_OPTIONS - 1;
  const sliced = optionItems.slice(0, maxModelSlots);

  const menu = new StringSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:model')
    .setPlaceholder('🤖 Changer de modèle (' + clampText(activeModel || provider, 60) + ')...');

  for (const item of sliced) {
    const opt = new StringSelectMenuOptionBuilder()
      .setLabel(item.label)
      .setValue(item.id)
      .setDescription(item.description)
      .setDefault(item.isDefault);
    menu.addOptions(opt);
  }

  menu.addOptions(
    new StringSelectMenuOptionBuilder()
      .setLabel('✏️ Saisir un modèle personnalisé…')
      .setValue(CUSTOM_MODEL_SENTINEL)
      .setDescription('Entrer le nom exact du modèle dans une fenêtre dédiée')
  );

  return new ActionRowBuilder().addComponents(menu);
}

function buildThinkingSelectRow(activeLevel) {
  const current = userKeys.GEMINI_THINKING_LEVELS.includes(activeLevel) ? activeLevel : 'auto';
  const menu = new StringSelectMenuBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'select:thinking')
    .setPlaceholder('🧠 Niveau de réflexion Gemini (thinking_level)...');

  for (const choice of THINKING_LEVEL_CHOICES) {
    menu.addOptions(
      new StringSelectMenuOptionBuilder()
        .setLabel(choice.label)
        .setValue(choice.value)
        .setDescription(clampText(choice.description, 100))
        .setEmoji(choice.emoji)
        .setDefault(choice.value === current)
    );
  }

  return new ActionRowBuilder().addComponents(menu);
}

function buildActionButtonsRow(status, decryptFailed, confirmClear) {
  if (confirmClear) {
    return new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:clear_confirm')
        .setLabel('✅ Confirmer la suppression')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:clear_cancel')
        .setLabel('↩️ Annuler')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  const buttons = [
    new ButtonBuilder()
      .setCustomId(CUSTOM_ID_PREFIX + 'btn:configure')
      .setLabel(status ? '🔑 Modifier la clé' : '🔑 Configurer une clé')
      .setStyle(ButtonStyle.Primary),
  ];

  if (status) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:test')
        .setLabel('🧪 Tester')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (status && !decryptFailed && status.provider === 'gemini') {
    const cascadeOn = status.geminiCascade !== false;
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:toggle_cascade')
        .setLabel(cascadeOn ? '🔄 Cascade : ON' : '🔄 Cascade : OFF')
        .setStyle(cascadeOn ? ButtonStyle.Success : ButtonStyle.Secondary)
    );
  }

  if (status && !decryptFailed) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:refresh')
        .setLabel('📊 Actualiser')
        .setStyle(ButtonStyle.Secondary)
    );
  }

  if (status) {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(CUSTOM_ID_PREFIX + 'btn:clear')
        .setLabel('🗑️ Supprimer')
        .setStyle(ButtonStyle.Danger)
    );
  }

  return new ActionRowBuilder().addComponents(...buttons);
}

function buildQuotaSection(userId, status, cfg) {
  const usage = apiUsage.getUsageSnapshot(userId);
  const cooldown =
    status.provider === 'gemini' && cfg?.apiKey
      ? gemini.getKeyCooldownStatus(cfg.apiKey, status.model)
      : null;

  let healthLine = '🟢 **Opérationnel**';
  if (cooldown) {
    healthLine = `🟠 **Cooldown actif** (fin ${formatDiscordTimestamp(cooldown.until, 'R')})`;
  } else if (usage.lastStatus === 'quota_429') {
    healthLine = '🔴 **Quota 429 récent**';
  } else if (usage.lastStatus === 'cascade') {
    healthLine = '🟡 **Cascade récente**';
  } else if (usage.lastStatus === 'error') {
    const codeLabel = usage.lastStatusCode ? ' (`HTTP ' + usage.lastStatusCode + '`)' : '';
    healthLine = `⚠️ **Dernier appel en erreur**${codeLabel}`;
  }

  const lines = [`• **État** : ${healthLine}`];

  const rl = usage.providerRateLimit;
  const reqBar =
    rl && rl.remainingRequests !== null && rl.limitRequests
      ? apiUsage.formatQuotaBar(rl.remainingRequests, rl.limitRequests)
      : null;
  const tokBar =
    rl && rl.remainingTokens !== null && rl.limitTokens
      ? apiUsage.formatQuotaBar(rl.remainingTokens, rl.limitTokens)
      : null;

  if (reqBar) {
    lines.push(
      `• **Quota requêtes API** : ${reqBar}${rl.resetRequests ? ` *(reset ${rl.resetRequests})*` : ''}`
    );
  }
  if (tokBar) {
    lines.push(
      `• **Quota tokens API** : ${tokBar}${rl.resetTokens ? ` *(reset ${rl.resetTokens})*` : ''}`
    );
  }
  if (!reqBar && !tokBar) {
    if (status.provider === 'gemini') {
      lines.push(
        '• **Plafond Google** : Non exposé par l’API Gemini → [Voir dans Google AI Studio](https://aistudio.google.com/rate-limit)'
      );
    } else {
      lines.push('• **Jauge fournisseur** : En attente d’en-têtes `x-ratelimit-*`');
    }
  }

  lines.push(
    `• **Requêtes aujourd’hui (CIVIS)** : \`${apiUsage.formatCompactNumber(usage.requestsToday)}\` *(RPM actuel : \`${usage.rpm}/min\`)*`
  );

  if (usage.tokensToday.total > 0) {
    const parts = [
      `entrée ${apiUsage.formatCompactNumber(usage.tokensToday.input)}`,
      `sortie ${apiUsage.formatCompactNumber(usage.tokensToday.output)}`,
    ];
    if (usage.tokensToday.thought > 0) {
      parts.push(`réflexion ${apiUsage.formatCompactNumber(usage.tokensToday.thought)}`);
    }
    lines.push(
      `• **Tokens aujourd’hui** : \`${apiUsage.formatCompactNumber(usage.tokensToday.total)}\` *(${parts.join(' • ')})*`
    );
  } else {
    lines.push('• **Tokens aujourd’hui** : `0`');
  }

  if (status.provider === 'gemini' || usage.cascadesToday > 0 || usage.rateLimitErrorsToday > 0) {
    lines.push(
      `• **Incidents / Cascades** : \`${usage.cascadesToday}\` cascade(s) • \`${usage.rateLimitErrorsToday}\` erreur(s) quota (429)`
    );
  }

  return {
    heading: '📊 Quota & Consommation',
    body: lines.join('\n'),
  };
}

function buildApiKeyPanelPayload(
  userId,
  { feedback = null, confirmClear = false, ephemeral = true } = {}
) {
  const status = userKeys.getUserStatus(userId);
  const cfg = status ? userKeys.getUserConfig(userId) : null;
  const decryptFailed = Boolean(status && !cfg);

  let color = COLORS.INFO;
  if (decryptFailed || feedback?.type === 'error') {
    color = COLORS.DANGER;
  } else if (confirmClear || feedback?.type === 'warning') {
    color = COLORS.WARNING;
  } else if (status) {
    color = COLORS.SUCCESS;
  }

  const sections = [];

  if (!status) {
    sections.push({
      heading: '⚙️ Configuration actuelle',
      body:
        '• **Mode actif** : 🤖 IA locale gratuite (`gemma3:1B` chat / `qwen2.5:3B` agent)\n' +
        '• **Clé API personnelle** : Aucune configurée\n' +
        '> Choisis un fournisseur ci-dessous ou clique sur **🔑 Configurer une clé** pour renseigner ta clé dans une fenêtre sécurisée.',
    });
  } else {
    const endpointLabel =
      status.provider === 'gemini'
        ? 'API native Interactions (`v1beta`)'
        : '`' + status.baseUrl + '`';
    const updatedMs = status.updatedAt ? Date.parse(status.updatedAt) : NaN;
    const updatedText = Number.isFinite(updatedMs)
      ? formatDiscordTimestamp(updatedMs, 'R')
      : 'inconnu';
    const modeLine = decryptFailed
      ? '⚠️ **Clé illisible** (reconfiguration requise)'
      : '🔐 **API personnelle active**';

    sections.push({
      heading: '⚙️ Configuration actuelle',
      body:
        `• **Mode actif** : ${modeLine}\n` +
        `• **Fournisseur** : ${status.label}\n` +
        `• **Modèle actif** : \`${status.model}\`\n` +
        `• **Clé enregistrée** : \`${status.maskedKey}\` *(chiffrée AES-256-GCM)*\n` +
        `• **Endpoint** : ${endpointLabel}\n` +
        `• **Mise à jour** : ${updatedText}`,
    });

    if (!decryptFailed && status.provider === 'gemini') {
      const thinkingLabel = formatThinkingLevelLabel(status.geminiThinkingLevel);
      const cascadeLine = formatCascadePreview(status.model, status.geminiCascade !== false);
      sections.push({
        heading: '✨ Infrastructure Gemini',
        body:
          '• **Transport** : API Gemini Interactions (`v1beta`) • `store: false`\n' +
          `• **Réflexion (thinking_level)** : ${thinkingLabel}\n` +
          `• **Cascade modèles réduits (429 / 503)** : ${cascadeLine}`,
      });
    }

    if (!decryptFailed) {
      sections.push(buildQuotaSection(userId, status, cfg));
    }
  }

  if (confirmClear && status) {
    sections.push({
      heading: '⚠️ Confirmer la suppression',
      body:
        'Veux-tu vraiment supprimer ta clé API **' +
        status.label +
        '** (`' +
        status.maskedKey +
        '`) ? CIVIS reviendra sur l’IA locale gratuite.',
    });
  } else if (feedback && (feedback.title || feedback.body)) {
    sections.push({
      heading: feedback.title || 'ℹ️ Diagnostic',
      body: feedback.body || '—',
    });
  }

  const actionRows = [];
  if (confirmClear && status) {
    actionRows.push(buildActionButtonsRow(status, decryptFailed, true));
  } else {
    actionRows.push(buildProviderSelectRow(status?.provider || null));
    if (status && !decryptFailed) {
      actionRows.push(buildModelSelectRow(userId, status));
      if (status.provider === 'gemini') {
        actionRows.push(buildThinkingSelectRow(status.geminiThinkingLevel));
      }
    }
    actionRows.push(buildActionButtonsRow(status, decryptFailed, false));
  }

  const card = buildV2Card({
    color,
    title: '🔐 CIVIS — Configuration API & IA',
    subtitle: status
      ? `${status.label} • \`${status.model}\``
      : 'IA locale gratuite active • API externe optionnelle',
    sections,
    footer: '🔒 Clés chiffrées AES-256-GCM • Bascule auto sur IA locale si indisponible',
    actionRows,
  });

  return buildV2Message(card, {
    ephemeral,
    allowedMentions: SAFE_ALLOWED_MENTIONS,
  });
}

function buildConfigureModal(providerId, existingStatus = null) {
  const key = Object.prototype.hasOwnProperty.call(userKeys.PROVIDERS, providerId)
    ? providerId
    : 'gemini';
  const preset = userKeys.PROVIDERS[key];
  const isSameProvider = existingStatus && existingStatus.provider === key;

  const modal = new ModalBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'modal:config:' + key)
    .setTitle(clampText('Configurer ' + preset.label, 45));

  const keyInput = new TextInputBuilder()
    .setCustomId('apikey_secret')
    .setLabel(clampText('Clé API (' + preset.label + ')', 45))
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(8)
    .setMaxLength(512)
    .setPlaceholder(key === 'gemini' ? 'AIza...' : 'Colle ta clé API ici');

  const modelInput = new TextInputBuilder()
    .setCustomId('apikey_model')
    .setLabel(key === 'custom' ? 'Modèle (requis)' : 'Modèle (optionnel)')
    .setStyle(TextInputStyle.Short)
    .setRequired(key === 'custom')
    .setMaxLength(120)
    .setPlaceholder(
      preset.defaultModel ? 'Défaut : ' + preset.defaultModel : 'Ex: llama-3.3-70b'
    );

  if (isSameProvider && existingStatus.model) {
    modelInput.setValue(String(existingStatus.model).slice(0, 120));
  }

  const rows = [
    new ActionRowBuilder().addComponents(keyInput),
    new ActionRowBuilder().addComponents(modelInput),
  ];

  if (key === 'custom') {
    const urlInput = new TextInputBuilder()
      .setCustomId('apikey_url')
      .setLabel('URL de base HTTPS OpenAI-compatible')
      .setStyle(TextInputStyle.Short)
      .setRequired(true)
      .setMaxLength(300)
      .setPlaceholder('https://api.exemple.com/v1');
    if (isSameProvider && existingStatus.baseUrl) {
      urlInput.setValue(String(existingStatus.baseUrl).slice(0, 300));
    }
    rows.push(new ActionRowBuilder().addComponents(urlInput));
  }

  modal.addComponents(...rows);
  return modal;
}

function buildCustomModelModal(currentModel = '') {
  const input = new TextInputBuilder()
    .setCustomId('apikey_custom_model')
    .setLabel('Nom exact du modèle')
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMaxLength(120)
    .setPlaceholder('Ex: gemini-4-hydrogen, gpt-4o-mini');

  if (currentModel) {
    input.setValue(String(currentModel).slice(0, 120));
  }

  return new ModalBuilder()
    .setCustomId(CUSTOM_ID_PREFIX + 'modal:model')
    .setTitle('Modèle personnalisé')
    .addComponents(new ActionRowBuilder().addComponents(input));
}

function formatVerifyFeedback(title, cfgSummary, verify) {
  const lines = [
    `• **Fournisseur** : ${cfgSummary.label}`,
    `• **Modèle testé** : \`${cfgSummary.model}\``,
    `• **Raison** : ${verify.reason}`,
  ];
  if (verify.apiMessage) {
    lines.push('• **Détail API** : `' + String(verify.apiMessage).slice(0, 220) + '`');
  }
  if (Array.isArray(verify.attemptErrors) && verify.attemptErrors.length > 0) {
    lines.push(
      '• **Essais auto** : ' + verify.attemptErrors.slice(0, 3).join(' | ').slice(0, 300)
    );
  }
  if (Array.isArray(verify.suggestedModels) && verify.suggestedModels.length > 0) {
    lines.push(
      '• **Modèles détectés** : ' +
        verify.suggestedModels
          .slice(0, 6)
          .map((m) => '`' + m + '`')
          .join(', ') +
        '\n> Tu peux maintenant les sélectionner directement dans le menu déroulant des modèles.'
    );
  }
  return {
    type: 'warning',
    title,
    body: lines.join('\n'),
  };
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

async function refreshDetectedModels(userId, cfg) {
  if (!cfg || !cfg.baseUrl || !cfg.apiKey) return 0;
  try {
    const listed = await llm.listAvailableModels(cfg, { timeoutMs: 8_000 });
    if (listed.ok && Array.isArray(listed.models) && listed.models.length > 0) {
      cacheDetectedModels(userId, cfg.provider, listed.models);
      return listed.models.length;
    }
  } catch {
    // Best-effort cache enrichment
  }
  return 0;
}

async function handleApiKeyCommand(interaction) {
  const userId = interaction.user?.id;
  if (!userId) return;
  return interaction.reply(buildApiKeyPanelPayload(userId, { ephemeral: true }));
}

async function handleApiKeySelect(interaction, { apiKeyRateLimit = defaultRateLimiter } = {}) {
  const userId = interaction.user?.id;
  const customId = String(interaction.customId || '');
  if (!userId || !customId.startsWith(CUSTOM_ID_PREFIX)) return;

  const selected = Array.isArray(interaction.values) ? interaction.values[0] : null;
  if (!selected) return;

  if (customId === CUSTOM_ID_PREFIX + 'select:provider') {
    const existingStatus = userKeys.getUserStatus(userId);
    const modal = buildConfigureModal(selected, existingStatus);
    return interaction.showModal(modal);
  }

  if (customId === CUSTOM_ID_PREFIX + 'select:model') {
    if (selected === CUSTOM_MODEL_SENTINEL) {
      const existingStatus = userKeys.getUserStatus(userId);
      return interaction.showModal(buildCustomModelModal(existingStatus?.model || ''));
    }

    const limit = apiKeyRateLimit.acquire(userId);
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
      const upd = userKeys.updateUserModel(userId, selected);
      if (!upd.ok) {
        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, {
            feedback: { type: 'error', title: '❌ Erreur', body: upd.error },
            ephemeral,
          })
        );
      }

      const cfg = userKeys.getUserConfig(userId);
      const verify = await llm.verifyAndResolveModel(cfg, { allowAutoPick: false });
      if (Array.isArray(verify.suggestedModels) && verify.suggestedModels.length > 0) {
        cacheDetectedModels(userId, cfg.provider, verify.suggestedModels);
      }

      const feedback = verify.ok
        ? {
            type: 'success',
            title: '🤖 Modèle mis à jour et vérifié',
            body: `• **Modèle** : \`${verify.model}\`\n• **Latence** : \`${verify.elapsedMs} ms\``,
          }
        : formatVerifyFeedback(
            '⚠️ Modèle enregistré, mais test échoué',
            upd.summary,
            verify
          );

      return await interaction.editReply(
        buildApiKeyPanelPayload(userId, { feedback, ephemeral })
      );
    } finally {
      apiKeyRateLimit.release(userId);
    }
  }

  if (customId === CUSTOM_ID_PREFIX + 'select:thinking') {
    const { ephemeral } = await deferComponentUpdate(interaction);
    const upd = userKeys.updateUserGeminiOptions(userId, { thinkingLevel: selected });
    const feedback = upd.ok
      ? {
          type: 'success',
          title: '🧠 Niveau de réflexion mis à jour',
          body: `• **thinking_level** : ${formatThinkingLevelLabel(upd.summary.geminiThinkingLevel)}`,
        }
      : { type: 'error', title: '❌ Erreur', body: upd.error };

    return interaction.editReply(buildApiKeyPanelPayload(userId, { feedback, ephemeral }));
  }
}

async function handleApiKeyButton(interaction, { apiKeyRateLimit = defaultRateLimiter } = {}) {
  const userId = interaction.user?.id;
  const customId = String(interaction.customId || '');
  if (!userId || !customId.startsWith(CUSTOM_ID_PREFIX)) return;

  if (customId === CUSTOM_ID_PREFIX + 'btn:configure') {
    const existingStatus = userKeys.getUserStatus(userId);
    const modal = buildConfigureModal(existingStatus?.provider || 'gemini', existingStatus);
    return interaction.showModal(modal);
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:clear') {
    return interaction.update(
      buildApiKeyPanelPayload(userId, { confirmClear: true, ephemeral: false })
    );
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:clear_cancel') {
    return interaction.update(buildApiKeyPanelPayload(userId, { ephemeral: false }));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:refresh') {
    return interaction.update(buildApiKeyPanelPayload(userId, { ephemeral: false }));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:clear_confirm') {
    const removed = userKeys.clearUserConfig(userId);
    clearDetectedModelsCache(userId);
    apiUsage.clearUserUsage(userId);
    return interaction.update(
      buildApiKeyPanelPayload(userId, {
        feedback: {
          type: 'info',
          title: removed ? '🗑️ Clé API supprimée' : '🤖 IA locale gratuite',
          body: removed
            ? 'Ta clé API personnelle a été supprimée. Retour sur l’IA locale gratuite.'
            : 'Aucune clé API configurée : tu utilises déjà l’IA locale gratuite.',
        },
        ephemeral: false,
      })
    );
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:toggle_cascade') {
    const { ephemeral } = await deferComponentUpdate(interaction);
    const currentStatus = userKeys.getUserStatus(userId);
    const nextCascade = currentStatus ? currentStatus.geminiCascade === false : true;
    const upd = userKeys.updateUserGeminiOptions(userId, { cascade: nextCascade });
    const feedback = upd.ok
      ? {
          type: 'success',
          title: upd.summary.geminiCascade
            ? '🔄 Cascade Gemini activée'
            : '⛔ Cascade Gemini désactivée',
          body: upd.summary.geminiCascade
            ? 'En cas de surcharge (`429`/`503`), CIVIS descendra automatiquement vers un modèle Gemini plus léger avec avertissement.'
            : 'En cas d’échec du modèle principal, CIVIS basculera directement sur l’IA locale gratuite.',
        }
      : { type: 'error', title: '❌ Erreur', body: upd.error };

    return interaction.editReply(buildApiKeyPanelPayload(userId, { feedback, ephemeral }));
  }

  if (customId === CUSTOM_ID_PREFIX + 'btn:test') {
    const limit = apiKeyRateLimit.acquire(userId);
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
      const cfg = userKeys.getUserConfig(userId);
      if (!cfg) {
        const hasRecord = Boolean(userKeys.getUserStatus(userId));
        const feedback = hasRecord
          ? {
              type: 'error',
              title: '🔑 Clé API illisible',
              body: 'Impossible de déchiffrer ta clé API enregistrée : clique sur **🔑 Modifier la clé** pour la reconfigurer.',
            }
          : {
              type: 'info',
              title: '🤖 IA locale gratuite active',
              body: 'Aucune clé API configurée : tu utilises l’IA locale gratuite.',
            };
        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, { feedback, ephemeral })
        );
      }

      const verify = await llm.verifyAndResolveModel(cfg, { allowAutoPick: true });
      if (Array.isArray(verify.suggestedModels) && verify.suggestedModels.length > 0) {
        cacheDetectedModels(userId, cfg.provider, verify.suggestedModels);
      }

      if (verify.ok) {
        let effectiveCfg = cfg;
        if (verify.autoSelected) {
          userKeys.updateUserModel(userId, verify.model);
          effectiveCfg = userKeys.getUserConfig(userId) || { ...cfg, model: verify.model };
        }
        const detectedCount = await refreshDetectedModels(userId, effectiveCfg);
        const autoNote = verify.autoSelected
          ? `\n• **Auto-ajustement** : \`${verify.previousModel}\` indisponible → bascule sur \`${verify.model}\``
          : '';
        const listNote =
          detectedCount > 0
            ? `\n• **Catalogue** : ${detectedCount} modèle(s) détecté(s) ajoutés au sélecteur`
            : '';
        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, {
            feedback: {
              type: 'success',
              title: verify.autoSelected
                ? '🔧 Connexion réparée et vérifiée'
                : '✅ Connexion API valide',
              body:
                `• **Latence** : \`${verify.elapsedMs} ms\`\n` +
                `• **Modèle** : \`${verify.model}\`` +
                autoNote +
                listNote,
            },
            ephemeral,
          })
        );
      }

      return await interaction.editReply(
        buildApiKeyPanelPayload(userId, {
          feedback: formatVerifyFeedback('❌ Test de connexion API échoué', cfg, verify),
          ephemeral,
        })
      );
    } finally {
      apiKeyRateLimit.release(userId);
    }
  }
}

async function handleApiKeyModal(interaction, { apiKeyRateLimit = defaultRateLimiter } = {}) {
  const userId = interaction.user?.id;
  const customId = String(interaction.customId || '');
  if (!userId || !customId.startsWith(CUSTOM_ID_PREFIX + 'modal:')) return;

  if (customId === CUSTOM_ID_PREFIX + 'modal:model') {
    const limit = apiKeyRateLimit.acquire(userId);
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
      const { ephemeral } = await deferModalResponse(interaction);
      const newModel = interaction.fields.getTextInputValue('apikey_custom_model');
      const upd = userKeys.updateUserModel(userId, newModel);
      if (!upd.ok) {
        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, {
            feedback: { type: 'error', title: '❌ Erreur', body: upd.error },
            ephemeral,
          })
        );
      }

      const cfg = userKeys.getUserConfig(userId);
      const verify = await llm.verifyAndResolveModel(cfg, { allowAutoPick: false });
      if (Array.isArray(verify.suggestedModels) && verify.suggestedModels.length > 0) {
        cacheDetectedModels(userId, cfg.provider, verify.suggestedModels);
      }

      const feedback = verify.ok
        ? {
            type: 'success',
            title: '🤖 Modèle personnalisé vérifié',
            body: `• **Modèle** : \`${verify.model}\`\n• **Latence** : \`${verify.elapsedMs} ms\``,
          }
        : formatVerifyFeedback(
            '⚠️ Modèle enregistré, mais test échoué',
            upd.summary,
            verify
          );

      return await interaction.editReply(
        buildApiKeyPanelPayload(userId, { feedback, ephemeral })
      );
    } finally {
      apiKeyRateLimit.release(userId);
    }
  }

  if (customId.startsWith(CUSTOM_ID_PREFIX + 'modal:config:')) {
    const provider = customId.slice((CUSTOM_ID_PREFIX + 'modal:config:').length).trim();
    const limit = apiKeyRateLimit.acquire(userId);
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
      const { ephemeral } = await deferModalResponse(interaction);
      const apiKey = interaction.fields.getTextInputValue('apikey_secret');
      const model = interaction.fields.getTextInputValue('apikey_model');
      let customUrl;
      if (provider === 'custom') {
        customUrl = interaction.fields.getTextInputValue('apikey_url');
        const dnsCheck = await userKeys.validateCustomUrlDns(customUrl);
        if (!dnsCheck.ok) {
          return await interaction.editReply(
            buildApiKeyPanelPayload(userId, {
              feedback: {
                type: 'error',
                title: '❌ URL personnalisée refusée',
                body: dnsCheck.error,
              },
              ephemeral,
            })
          );
        }
      }

      const res = userKeys.setUserConfig(userId, {
        provider,
        apiKey,
        model,
        customUrl,
      });

      if (!res.ok) {
        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, {
            feedback: {
              type: 'error',
              title: '❌ Erreur de configuration',
              body: res.error,
            },
            ephemeral,
          })
        );
      }

      const savedCfg = userKeys.getUserConfig(userId);
      const verify = await llm.verifyAndResolveModel(savedCfg, {
        allowAutoPick: !String(model || '').trim(),
      });
      if (Array.isArray(verify.suggestedModels) && verify.suggestedModels.length > 0) {
        cacheDetectedModels(userId, savedCfg.provider, verify.suggestedModels);
      }

      if (verify.ok) {
        let effectiveCfg = savedCfg;
        if (verify.autoSelected) {
          userKeys.updateUserModel(userId, verify.model);
          effectiveCfg = userKeys.getUserConfig(userId) || {
            ...savedCfg,
            model: verify.model,
          };
        }
        const detectedCount = await refreshDetectedModels(userId, effectiveCfg);
        const autoNote = verify.autoSelected
          ? ` *(ajusté automatiquement, \`${verify.previousModel}\` indisponible)*`
          : '';
        const listNote =
          detectedCount > 0
            ? `\n• **Catalogue** : ${detectedCount} modèle(s) détecté(s) ajoutés au sélecteur`
            : '';

        return await interaction.editReply(
          buildApiKeyPanelPayload(userId, {
            feedback: {
              type: 'success',
              title: '🔐 Clé API enregistrée et vérifiée',
              body:
                `• **Latence** : \`${verify.elapsedMs} ms\`\n` +
                `• **Fournisseur** : ${res.summary.label}\n` +
                `• **Modèle** : \`${verify.model}\`${autoNote}\n` +
                `• **Clé** : \`${res.summary.maskedKey}\`` +
                listNote,
            },
            ephemeral,
          })
        );
      }

      return await interaction.editReply(
        buildApiKeyPanelPayload(userId, {
          feedback: formatVerifyFeedback(
            '⚠️ Clé enregistrée, mais test échoué',
            res.summary,
            verify
          ),
          ephemeral,
        })
      );
    } finally {
      apiKeyRateLimit.release(userId);
    }
  }
}

module.exports = {
  CUSTOM_ID_PREFIX,
  CUSTOM_MODEL_SENTINEL,
  THINKING_LEVEL_CHOICES,
  getPresetModelsForProvider,
  cacheDetectedModels,
  getCachedDetectedModels,
  clearDetectedModelsCache,
  buildApiKeyPanelPayload,
  buildConfigureModal,
  buildCustomModelModal,
  handleApiKeyCommand,
  handleApiKeySelect,
  handleApiKeyButton,
  handleApiKeyModal,
};
