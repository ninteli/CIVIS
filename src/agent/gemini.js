const crypto = require('crypto');
const apiUsage = require('./api-usage');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_CASCADE_MAX_STEPS = 3;
const GEMINI_COOLDOWN_MS = 45_000;
const GEMINI_RETRY_MIN_MS = 600;
const GEMINI_RETRY_MAX_MS = 1200;
const GEMINI_MAX_RETRY_AFTER_MS = 3000;
const MAX_COOLDOWN_ENTRIES = 500;

const GEMINI_PRESET_MODELS = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    description: 'Rapide & agentique (Free Tier / Payant)',
    tier: 'free',
  },
  {
    id: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash',
    description: 'Équilibré & fiable (Free Tier / Payant)',
    tier: 'free',
  },
  {
    id: 'gemini-3.6-flash',
    label: 'Gemini 3.6 Flash',
    description: 'Rapide & économe (Free Tier / Payant)',
    tier: 'free',
  },
  {
    id: 'gemini-3.5-flash-lite',
    label: 'Gemini 3.5 Flash-Lite',
    description: 'Ultra-rapide haut débit (Free Tier / Payant)',
    tier: 'free',
  },
  {
    id: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    description: 'Léger & faible latence (Free Tier / Payant)',
    tier: 'free',
  },
  {
    id: 'gemini-4-argon',
    label: 'Gemini 4 Argon',
    description: 'Raisonnement efficace (Payant)',
    tier: 'paid',
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    description: 'Frontière rapide (Payant)',
    tier: 'paid',
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    description: 'Raisonnement maximal (Payant)',
    tier: 'paid',
  },
];

const modelCooldowns = new Map();

function normalizeGeminiApiBase(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw) return GEMINI_API_BASE;
  const cleaned = raw
    .replace(/\/+$/, '')
    .replace(/\/openai$/i, '')
    .replace(/\/+$/, '');
  return cleaned || GEMINI_API_BASE;
}

/**
 * Classe les modeles Gemini pour l'auto-selection :
 * - gemini-4-hydrogen (Free Tier rapide) en tete
 * - gemini-3.x-flash ensuite
 * - gemini-4 payants (argon/neon/carbon) puis pro
 */
function scoreGeminiModel(id) {
  const lower = String(id || '').toLowerCase();
  const verMatch = lower.match(/gemini-(\d+(?:\.\d+)?)/);
  const version = verMatch ? parseFloat(verMatch[1]) : 0;
  const isHydrogen = lower.includes('hydrogen');
  const isPaidGemini4 =
    lower.includes('argon') || lower.includes('neon') || lower.includes('carbon');
  const isFlash = lower.includes('flash');
  const isPro = lower.includes('pro');
  const isLite = lower.includes('lite');
  const isUnstable = /\b(exp|preview)\b|-\d{3,}/i.test(lower);

  let tierScore = 0;
  if (isHydrogen) tierScore = 60000;
  else if (isFlash) tierScore = 50000;
  else if (isPaidGemini4) tierScore = 30000;
  else if (isPro) tierScore = 20000;

  let paidVariantBonus = 0;
  if (lower.includes('argon')) paidVariantBonus = 3;
  else if (lower.includes('neon')) paidVariantBonus = 2;
  else if (lower.includes('carbon')) paidVariantBonus = 1;

  return (
    tierScore +
    Math.round(version * 1000) +
    (isLite ? 0 : 20) +
    (isUnstable ? 0 : 10) +
    paidVariantBonus
  );
}

/**
 * Construit la chaine de repli vers des modeles Gemini plus legers compatibles Free Tier.
 */
function buildGeminiCascadeChain(primaryModel, { maxSteps = GEMINI_CASCADE_MAX_STEPS } = {}) {
  const primary = String(primaryModel || '').trim().toLowerCase();
  let chain;

  if (
    primary.startsWith('gemini-4-carbon') ||
    primary.startsWith('gemini-4-neon') ||
    primary.startsWith('gemini-4-argon')
  ) {
    chain = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
  } else if (primary.startsWith('gemini-4-hydrogen')) {
    chain = ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
  } else if (primary.startsWith('gemini-3.8-flash')) {
    chain = ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
  } else if (
    primary.startsWith('gemini-3.6-flash') ||
    primary.startsWith('gemini-3.7-flash') ||
    primary.startsWith('gemini-3-flash-preview')
  ) {
    chain = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
  } else if (primary.startsWith('gemini-3.5-flash-lite')) {
    chain = ['gemini-3.1-flash-lite'];
  } else if (primary.startsWith('gemini-3.1-flash-lite')) {
    chain = [];
  } else {
    chain = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
  }

  const out = [];
  const seen = new Set();
  for (const cand of chain) {
    const clean = cand.toLowerCase();
    if (clean !== primary && !seen.has(clean)) {
      seen.add(clean);
      out.push(cand);
    }
  }
  return out.slice(0, Math.max(0, maxSteps));
}

/**
 * Resout le thinking_level compatible avec le modele Gemini cible.
 */
function resolveGeminiThinkingLevel(modelId, preferredLevel = 'auto', localRole = 'chat') {
  const lower = String(modelId || '').trim().toLowerCase();
  if (/^(gemma-|gemini-2\.0-|text-embedding|gemini-embedding|imagen-)/.test(lower)) {
    return undefined;
  }

  const supportsMinimal = /^gemini-(3\.6-flash|3\.5-flash-lite|3\.1-flash-lite|3-flash-preview)/.test(
    lower
  );
  const isLite = /flash-lite/.test(lower);
  const pref = String(preferredLevel || 'auto').trim().toLowerCase();

  if (pref === 'auto' || !pref) {
    if (localRole === 'agent') {
      return isLite ? 'low' : 'medium';
    }
    return supportsMinimal ? 'minimal' : 'low';
  }

  if (pref === 'minimal') {
    return supportsMinimal ? 'minimal' : 'low';
  }

  if (pref === 'low' || pref === 'medium' || pref === 'high') {
    return pref;
  }

  return localRole === 'agent' ? 'medium' : 'low';
}

/**
 * Convertit des messages [{role, content}] au format Gemini Interactions (system_instruction + input).
 */
function convertMessagesToInteractionsPayload(messages) {
  const systemParts = [];
  const turns = [];

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').trim().toLowerCase();
    const content = msg.content === undefined || msg.content === null ? '' : String(msg.content);

    if (role === 'system') {
      const trimmed = content.trim();
      if (trimmed) systemParts.push(trimmed);
      continue;
    }

    if (role !== 'user' && role !== 'assistant') continue;
    if (role === 'assistant' && turns.length === 0) continue;

    const prev = turns[turns.length - 1];
    if (prev && prev.role === role) {
      if (prev.text && content) {
        prev.text = prev.text + '\n\n' + content;
      } else if (content) {
        prev.text = content;
      }
    } else {
      turns.push({ role, text: content });
    }
  }

  const systemInstruction = systemParts.length > 0 ? systemParts.join('\n\n') : undefined;

  let input = '';
  if (turns.length === 1 && turns[0].role === 'user') {
    input = turns[0].text;
  } else if (turns.length > 0) {
    input = turns.map((turn) => ({
      type: turn.role === 'user' ? 'user_input' : 'model_output',
      content: [{ type: 'text', text: turn.text }],
    }));
  }

  return { systemInstruction, input };
}

/**
 * Extrait le texte final depuis la reponse Interactions (en ignorant les etapes thought).
 */
function extractInteractionText(data) {
  if (typeof data?.output_text === 'string' && data.output_text) {
    return data.output_text;
  }

  const steps = Array.isArray(data?.steps) ? data.steps : [];
  if (steps.length > 0) {
    const trailingTextParts = [];
    for (let i = steps.length - 1; i >= 0; i -= 1) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      if (step.type === 'model_output') {
        const blocks = Array.isArray(step.content) ? step.content : [];
        const stepTexts = [];
        for (const block of blocks) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            stepTexts.push(block.text);
          }
        }
        if (stepTexts.length > 0) {
          trailingTextParts.unshift(stepTexts.join(''));
        }
      } else if (trailingTextParts.length > 0) {
        break;
      }
    }
    if (trailingTextParts.length > 0) {
      return trailingTextParts.join('');
    }
  }

  // Repli defensif si un proxy renvoie un format choices/outputs
  if (typeof data?.choices?.[0]?.message?.content === 'string') {
    return data.choices[0].message.content;
  }
  return '';
}

function parseRetryAfterMs(headers, nowFn = Date.now) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number.parseFloat(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : null;
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    return Math.max(0, parsedMs - nowFn());
  }
  return null;
}

async function defaultReadResponseText(res) {
  if (typeof res?.text === 'function') {
    return res.text();
  }
  return null;
}

function defaultExtractSafeError(rawText, apiKey) {
  let msg = String(rawText || '');
  try {
    const parsed = JSON.parse(msg);
    if (Array.isArray(parsed) && parsed[0]?.error?.message) {
      msg = String(parsed[0].error.message);
    } else if (parsed?.error?.message) {
      msg = String(parsed.error.message);
    } else if (parsed?.message) {
      msg = String(parsed.message);
    }
  } catch {
    // Raw text fallback
  }
  if (apiKey && typeof apiKey === 'string') {
    msg = msg.split(apiKey).join('[REDACTED]');
  }
  return msg.replace(/\s+/g, ' ').trim().slice(0, 180);
}

function getKeyFingerprint(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
}

function pruneCooldowns(nowMs) {
  for (const [k, entry] of modelCooldowns.entries()) {
    if (!entry || entry.until <= nowMs) {
      modelCooldowns.delete(k);
    }
  }
  while (modelCooldowns.size >= MAX_COOLDOWN_ENTRIES) {
    const oldest = modelCooldowns.keys().next().value;
    if (!oldest) break;
    modelCooldowns.delete(oldest);
  }
}

function getActiveCooldown(fingerprint, modelId, nowMs) {
  const key = `${fingerprint}:${String(modelId || '').toLowerCase()}`;
  const entry = modelCooldowns.get(key);
  if (!entry) return null;
  if (entry.until <= nowMs) {
    modelCooldowns.delete(key);
    return null;
  }
  return entry;
}

function setCooldown(fingerprint, modelId, ttlMs, reason, nowMs) {
  if (!ttlMs || ttlMs <= 0) return;
  pruneCooldowns(nowMs);
  const key = `${fingerprint}:${String(modelId || '').toLowerCase()}`;
  modelCooldowns.set(key, {
    until: nowMs + ttlMs,
    reason: reason || "impossible d'utiliser le modèle API par fort usage",
  });
}

function clearCooldown(fingerprint, modelId) {
  const key = `${fingerprint}:${String(modelId || '').toLowerCase()}`;
  modelCooldowns.delete(key);
}

function clearCooldowns() {
  modelCooldowns.clear();
}

function getKeyCooldownStatus(apiKey, modelId, nowMs = Date.now()) {
  if (!apiKey || !modelId) return null;
  const fingerprint = getKeyFingerprint(apiKey);
  const entry = getActiveCooldown(fingerprint, modelId, nowMs);
  if (!entry) return null;
  return {
    until: entry.until,
    remainingMs: Math.max(0, entry.until - nowMs),
    reason: entry.reason || null,
  };
}

const NON_RETRYABLE_BAD_KEY_RE =
  /(api[\s_-]*key.*(invalid|not valid|expired|missing|incorrect|revoked)|invalid[\s_-]*api[\s_-]*key|api_key_invalid|authentication|unauthenticated|permission_denied)/i;

function isRetryableGeminiError(err) {
  const status = err?.status;
  if (status === 401 || status === 403 || status === 404) return false;
  if (status === 400) return false;
  if (status === 429 || status === 408 || status === 503 || status === 529) return true;
  if (typeof status === 'number' && status >= 500) return true;
  if (typeof status === 'number' && status >= 400) return false;
  return true;
}

function isCascadeEligibleError(err) {
  const status = err?.status;
  const apiMsg = String(err?.apiMessage || err?.message || '');
  if (status === 401 || status === 403) return false;
  if (status === 400 && NON_RETRYABLE_BAD_KEY_RE.test(apiMsg)) return false;
  if (status === 400) return false;
  if (status === 404) return true;
  return isRetryableGeminiError(err);
}

async function callGeminiInteractions({
  baseUrl,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  thinkingLevel = 'auto',
  localRole = 'chat',
  isTest = false,
  timeoutMs = 25_000,
  fetchFn = fetch,
  nowFn = Date.now,
  readResponseTextWithLimit,
  extractSafeApiErrorMessage,
  maxResponseBytes = 1024 * 1024,
  maxErrorBytes = 64 * 1024,
}) {
  const endpoint = normalizeGeminiApiBase(baseUrl) + '/interactions';
  const readText = readResponseTextWithLimit || ((res) => defaultReadResponseText(res));
  const sanitizeErr = extractSafeApiErrorMessage || defaultExtractSafeError;

  const { systemInstruction, input } = convertMessagesToInteractionsPayload(messages);
  const resolvedThinkingLevel = resolveGeminiThinkingLevel(model, thinkingLevel, localRole);

  let resolvedMaxOutputTokens = maxTokens;
  if (
    !isTest &&
    resolvedThinkingLevel &&
    resolvedThinkingLevel !== 'minimal' &&
    resolvedMaxOutputTokens !== undefined &&
    resolvedMaxOutputTokens !== null
  ) {
    resolvedMaxOutputTokens = Math.max(
      Number(resolvedMaxOutputTokens) || 0,
      localRole === 'agent' ? 2048 : 1024
    );
  }

  const generationConfig = {};
  if (resolvedMaxOutputTokens !== undefined && resolvedMaxOutputTokens !== null) {
    generationConfig.max_output_tokens = resolvedMaxOutputTokens;
  }
  if (resolvedThinkingLevel) {
    generationConfig.thinking_level = resolvedThinkingLevel;
  }
  if (!isTest && temperature !== undefined && temperature !== null) {
    generationConfig.temperature = temperature;
  }

  const body = {
    model,
    input,
    store: false,
  };
  if (systemInstruction) {
    body.system_instruction = systemInstruction;
  }
  if (Object.keys(generationConfig).length > 0) {
    body.generation_config = generationConfig;
  }

  const fetchOptions = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(body),
    redirect: 'error',
  };
  if (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
    fetchOptions.signal = AbortSignal.timeout(timeoutMs);
  }

  const startedAt = nowFn();
  const res = await fetchFn(endpoint, fetchOptions);

  if (!res.ok) {
    const errText = await readText(res, maxErrorBytes).catch(() => '');
    const apiMessage = sanitizeErr(errText || '', apiKey);
    const err = new Error('Gemini HTTP ' + res.status + (apiMessage ? ': ' + apiMessage : ''));
    err.status = res.status;
    err.apiMessage = apiMessage;
    err.responseHeaders = res.headers || null;
    const retryAfterMs = parseRetryAfterMs(res.headers, nowFn);
    if (retryAfterMs !== null) {
      err.retryAfterMs = retryAfterMs;
    }
    throw err;
  }

  const rawText = await readText(res, maxResponseBytes);
  const data = rawText !== null ? JSON.parse(rawText) : await res.json();
  const elapsedMs = Math.max(0, nowFn() - startedAt);
  const content = extractInteractionText(data);
  const usage = data?.usage || {};

  return {
    content,
    headers: res.headers || null,
    stats: {
      model: data?.model || model || null,
      elapsedMs,
      promptTokens: usage.total_input_tokens ?? usage.initial_input_tokens ?? null,
      completionTokens: usage.total_output_tokens ?? null,
      thoughtTokens: usage.total_thought_tokens ?? null,
      cachedTokens: usage.total_cached_tokens ?? null,
      totalTokens: usage.total_tokens ?? null,
      tokensPerSecond: null,
      transport: 'gemini-interactions',
      thinkingLevel: resolvedThinkingLevel || null,
    },
  };
}

async function listGeminiModels(
  userConfig,
  {
    timeoutMs = 10_000,
    fetchFn = fetch,
    readResponseTextWithLimit,
    extractSafeApiErrorMessage,
    maxResponseBytes = 1024 * 1024,
    maxErrorBytes = 64 * 1024,
    classifyApiError,
  } = {}
) {
  if (!userConfig || !userConfig.apiKey) {
    return { ok: false, status: null, error: 'Configuration API Gemini incomplete.' };
  }

  const endpoint = normalizeGeminiApiBase(userConfig.baseUrl) + '/models?pageSize=100';
  const readText = readResponseTextWithLimit || ((res) => defaultReadResponseText(res));
  const sanitizeErr = extractSafeApiErrorMessage || defaultExtractSafeError;

  try {
    const fetchOptions = {
      method: 'GET',
      headers: {
        'x-goog-api-key': userConfig.apiKey,
      },
      redirect: 'error',
    };
    if (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
      fetchOptions.signal = AbortSignal.timeout(timeoutMs);
    }

    const res = await fetchFn(endpoint, fetchOptions);
    if (!res.ok) {
      const errText = await readText(res, maxErrorBytes).catch(() => '');
      return {
        ok: false,
        status: res.status,
        error: sanitizeErr(errText || '', userConfig.apiKey),
      };
    }

    const rawText = await readText(res, maxResponseBytes);
    const data = rawText !== null ? JSON.parse(rawText) : await res.json();
    const rawList = Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data?.data)
        ? data.data
        : [];

    const seen = new Set();
    const models = [];
    for (const item of rawList) {
      if (
        item &&
        typeof item === 'object' &&
        Array.isArray(item.supportedGenerationMethods) &&
        !item.supportedGenerationMethods.includes('generateContent')
      ) {
        continue;
      }
      const rawId = typeof item === 'string' ? item : item?.name || item?.id || '';
      const id = String(rawId).replace(/^models\//i, '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        models.push(id);
      }
    }

    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      status: err?.status || null,
      error:
        err?.apiMessage ||
        (classifyApiError ? classifyApiError(err, err?.status) : err?.message || 'Erreur reseau'),
    };
  }
}

async function testGeminiConfig(
  userConfig,
  {
    timeoutMs = 15_000,
    fetchFn = fetch,
    nowFn = Date.now,
    classifyApiError,
    readResponseTextWithLimit,
    extractSafeApiErrorMessage,
    maxResponseBytes,
    maxErrorBytes,
  } = {}
) {
  try {
    const res = await callGeminiInteractions({
      baseUrl: userConfig.baseUrl,
      apiKey: userConfig.apiKey,
      model: userConfig.model,
      messages: [{ role: 'user', content: 'Reply OK' }],
      maxTokens: 256,
      temperature: undefined,
      thinkingLevel: userConfig.geminiThinkingLevel || 'auto',
      localRole: 'chat',
      isTest: true,
      timeoutMs,
      fetchFn,
      nowFn,
      readResponseTextWithLimit,
      extractSafeApiErrorMessage,
      maxResponseBytes,
      maxErrorBytes,
    });
    return {
      ok: true,
      model: res.stats.model || userConfig.model,
      elapsedMs: res.stats.elapsedMs,
    };
  } catch (err) {
    return {
      ok: false,
      status: err?.status || null,
      reason: classifyApiError
        ? classifyApiError(err, err?.status)
        : err?.apiMessage || err?.message || 'Erreur Gemini',
      apiMessage: err?.apiMessage || '',
    };
  }
}

async function chatWithCascade(messages, options = {}) {
  const userConfig = options.userConfig;
  const fetchFn = options.fetchFn || fetch;
  const sleepFn = options.sleepFn || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const nowFn = options.nowFn || Date.now;
  const randomFn = options.randomFn || Math.random;
  const classifyErr =
    options.classifyApiError ||
    ((err, status) => err?.apiMessage || err?.message || 'Erreur API (' + (status || 'reseau') + ')');

  const primaryModel = userConfig.model || 'gemini-4-hydrogen';
  const cascadeEnabled = userConfig.geminiCascade !== false;
  const cascadeChain = cascadeEnabled ? buildGeminiCascadeChain(primaryModel) : [];
  const fingerprint = getKeyFingerprint(userConfig.apiKey);
  const trackingUserId = options.userId || userConfig?.userId || null;

  const recordUsage = ({ model, ok, statusCode = 200, cascade = false, hadRateLimit = false, stats = null, headers = null }) => {
    if (!trackingUserId) return;
    apiUsage.recordApiCall({
      userId: trackingUserId,
      provider: 'gemini',
      model,
      ok,
      statusCode,
      cascade,
      hadRateLimit,
      stats,
      headers,
      nowMs: nowFn(),
    });
  };

  const invokeModel = (modelId) =>
    callGeminiInteractions({
      baseUrl: userConfig.baseUrl,
      apiKey: userConfig.apiKey,
      model: modelId,
      messages,
      maxTokens: options.maxTokens,
      temperature: options.temperature,
      thinkingLevel: userConfig.geminiThinkingLevel || 'auto',
      localRole: options.localRole || 'chat',
      isTest: false,
      timeoutMs: options.timeoutMs ?? 25_000,
      fetchFn,
      nowFn,
      readResponseTextWithLimit: options.readResponseTextWithLimit,
      extractSafeApiErrorMessage: options.extractSafeApiErrorMessage,
      maxResponseBytes: options.maxResponseBytes,
      maxErrorBytes: options.maxErrorBytes,
    });

  let triedModels = [primaryModel];
  let primaryFailureReason = null;
  let skippedPrimaryByCooldown = false;
  let lastErr = null;

  const activePrimaryCooldown =
    cascadeEnabled && cascadeChain.length > 0
      ? getActiveCooldown(fingerprint, primaryModel, nowFn())
      : null;

  if (activePrimaryCooldown) {
    skippedPrimaryByCooldown = true;
    primaryFailureReason = activePrimaryCooldown.reason;
  } else {
    try {
      const res = await invokeModel(primaryModel);
      clearCooldown(fingerprint, primaryModel);
      const effectiveModel = res.stats.model || primaryModel;
      recordUsage({ model: effectiveModel, ok: true, stats: res.stats, headers: res.headers });
      return {
        content: res.content,
        stats: {
          ...res.stats,
          model: effectiveModel,
          source: 'api',
          provider: userConfig.label,
        },
      };
    } catch (err) {
      if (!isCascadeEligibleError(err)) {
        recordUsage({
          model: primaryModel,
          ok: false,
          statusCode: err?.status ?? null,
          headers: err?.responseHeaders ?? null,
        });
        throw err;
      }
      lastErr = err;
      primaryFailureReason = classifyErr(err, err?.status);

      if (err?.status !== 404 && isRetryableGeminiError(err)) {
        const retryAfterMs = err?.retryAfterMs;
        if (Number.isFinite(retryAfterMs) && retryAfterMs > GEMINI_MAX_RETRY_AFTER_MS) {
          const ttl = Math.max(GEMINI_COOLDOWN_MS, Math.min(retryAfterMs, 120_000));
          setCooldown(fingerprint, primaryModel, ttl, primaryFailureReason, nowFn());
        } else {
          const waitMs =
            Number.isFinite(retryAfterMs) && retryAfterMs > 0
              ? retryAfterMs
              : Math.round(
                  GEMINI_RETRY_MIN_MS + randomFn() * (GEMINI_RETRY_MAX_MS - GEMINI_RETRY_MIN_MS)
                );
          if (waitMs > 0) {
            await sleepFn(waitMs);
          }

          try {
            const retryRes = await invokeModel(primaryModel);
            clearCooldown(fingerprint, primaryModel);
            const effectiveModel = retryRes.stats.model || primaryModel;
            recordUsage({
              model: effectiveModel,
              ok: true,
              hadRateLimit: lastErr?.status === 429,
              stats: retryRes.stats,
              headers: retryRes.headers,
            });
            return {
              content: retryRes.content,
              stats: {
                ...retryRes.stats,
                model: effectiveModel,
                source: 'api',
                provider: userConfig.label,
                retried: true,
              },
            };
          } catch (retryErr) {
            lastErr = retryErr;
            if (!isCascadeEligibleError(retryErr)) {
              recordUsage({
                model: primaryModel,
                ok: false,
                statusCode: retryErr?.status ?? null,
                hadRateLimit: retryErr?.status === 429,
                headers: retryErr?.responseHeaders ?? null,
              });
              throw retryErr;
            }
            primaryFailureReason = classifyErr(retryErr, retryErr?.status);
            setCooldown(
              fingerprint,
              primaryModel,
              GEMINI_COOLDOWN_MS,
              primaryFailureReason,
              nowFn()
            );
          }
        }
      } else if (err?.status === 404) {
        setCooldown(fingerprint, primaryModel, GEMINI_COOLDOWN_MS, primaryFailureReason, nowFn());
      }

      if (!cascadeEnabled || cascadeChain.length === 0) {
        recordUsage({
          model: primaryModel,
          ok: false,
          statusCode: lastErr?.status ?? null,
          hadRateLimit: lastErr?.status === 429,
          headers: lastErr?.responseHeaders ?? null,
        });
        lastErr.primaryReason = primaryFailureReason;
        throw lastErr;
      }
    }
  }

  for (let i = 0; i < cascadeChain.length; i += 1) {
    const candidateModel = cascadeChain[i];
    const candCooldown = getActiveCooldown(fingerprint, candidateModel, nowFn());
    const hasHealthyAhead = cascadeChain
      .slice(i + 1)
      .some((m) => !getActiveCooldown(fingerprint, m, nowFn()));
    if (candCooldown && hasHealthyAhead) {
      continue;
    }

    triedModels.push(candidateModel);

    try {
      const candRes = await invokeModel(candidateModel);
      clearCooldown(fingerprint, candidateModel);
      const effectiveModel = candRes.stats.model || candidateModel;
      recordUsage({
        model: effectiveModel,
        ok: true,
        cascade: true,
        hadRateLimit: lastErr?.status === 429,
        stats: candRes.stats,
        headers: candRes.headers,
      });
      return {
        content: candRes.content,
        stats: {
          ...candRes.stats,
          model: effectiveModel,
          source: 'api',
          provider: userConfig.label,
          cascade: {
            fromModel: primaryModel,
            toModel: effectiveModel,
            reason: primaryFailureReason,
            path: triedModels,
            skippedPrimaryByCooldown,
          },
        },
      };
    } catch (candErr) {
      lastErr = candErr;
      if (!isCascadeEligibleError(candErr)) {
        recordUsage({
          model: candidateModel,
          ok: false,
          statusCode: candErr?.status ?? null,
          hadRateLimit: candErr?.status === 429,
          headers: candErr?.responseHeaders ?? null,
        });
        throw candErr;
      }
      if (
        candErr?.status === 429 ||
        candErr?.status === 503 ||
        candErr?.status === 529 ||
        candErr?.status === 404
      ) {
        setCooldown(
          fingerprint,
          candidateModel,
          GEMINI_COOLDOWN_MS,
          classifyErr(candErr, candErr?.status),
          nowFn()
        );
      }
    }
  }

  const finalErr = lastErr || new Error('Cascade Gemini echouee.');
  recordUsage({
    model: primaryModel,
    ok: false,
    statusCode: finalErr?.status ?? null,
    hadRateLimit: finalErr?.status === 429,
    headers: finalErr?.responseHeaders ?? null,
  });
  finalErr.primaryReason = primaryFailureReason;
  finalErr.cascadePath = triedModels;
  throw finalErr;
}

module.exports = {
  GEMINI_API_BASE,
  GEMINI_PRESET_MODELS,
  GEMINI_CASCADE_MAX_STEPS,
  GEMINI_COOLDOWN_MS,
  GEMINI_RETRY_MIN_MS,
  GEMINI_RETRY_MAX_MS,
  GEMINI_MAX_RETRY_AFTER_MS,
  normalizeGeminiApiBase,
  scoreGeminiModel,
  buildGeminiCascadeChain,
  resolveGeminiThinkingLevel,
  convertMessagesToInteractionsPayload,
  extractInteractionText,
  parseRetryAfterMs,
  isRetryableGeminiError,
  isCascadeEligibleError,
  callGeminiInteractions,
  listGeminiModels,
  testGeminiConfig,
  chatWithCascade,
  clearCooldowns,
  getKeyCooldownStatus,
};
