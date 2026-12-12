const { validateCustomUrlDns } = require('./user-keys');
const gemini = require('./gemini');
const apiUsage = require('./api-usage');
let undici = null;
try {
  undici = require('undici');
} catch {
  undici = null;
}

const LLM_URL = process.env.LLM_URL || 'http://127.0.0.1:8080';
const MAX_LLM_RESPONSE_BYTES = 1024 * 1024; // 1 Mo
const MAX_LLM_ERROR_BYTES = 64 * 1024; // 64 Ko

function parseEnvInt(raw, fallback, min = 0) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const DEFAULT_LOCAL_TIMEOUT_MS = parseEnvInt(process.env.LLM_LOCAL_TIMEOUT_MS, 90_000, 1_000);
const DEFAULT_LOCAL_MAX_CONCURRENT = parseEnvInt(process.env.LLM_LOCAL_MAX_CONCURRENT, 1, 1);
const DEFAULT_LOCAL_MAX_QUEUE = parseEnvInt(process.env.LLM_LOCAL_MAX_QUEUE, 8, 0);
const DEFAULT_LOCAL_QUEUE_WAIT_MS = parseEnvInt(process.env.LLM_LOCAL_QUEUE_WAIT_MS, 45_000, 1_000);

function createLocalLlmQueue({
  maxConcurrent = DEFAULT_LOCAL_MAX_CONCURRENT,
  maxQueue = DEFAULT_LOCAL_MAX_QUEUE,
  maxWaitMs = DEFAULT_LOCAL_QUEUE_WAIT_MS,
} = {}) {
  const safeMaxConcurrent = Math.max(1, Number.isFinite(maxConcurrent) ? Math.floor(maxConcurrent) : 1);
  const safeMaxQueue = Math.max(0, Number.isFinite(maxQueue) ? Math.floor(maxQueue) : 0);
  const safeDefaultWaitMs = Math.max(1, Number.isFinite(maxWaitMs) ? Math.floor(maxWaitMs) : 45_000);

  let active = 0;
  const queue = [];

  function drain() {
    while (active < safeMaxConcurrent && queue.length > 0) {
      const item = queue.shift();
      if (!item || item.settled) continue;
      item.settled = true;
      clearTimeout(item.timer);
      active += 1;
      Promise.resolve()
        .then(() => item.taskFn())
        .then(item.resolve, item.reject)
        .finally(() => {
          active = Math.max(0, active - 1);
          drain();
        });
    }
  }

  function run(taskFn, { maxWaitMs: overrideWaitMs } = {}) {
    if (active < safeMaxConcurrent) {
      active += 1;
      return Promise.resolve()
        .then(() => taskFn())
        .finally(() => {
          active = Math.max(0, active - 1);
          drain();
        });
    }

    if (queue.length >= safeMaxQueue) {
      const err = new Error(
        "File d'attente du serveur IA local saturee (" + queue.length + ' en attente).'
      );
      err.status = 503;
      err.code = 'LOCAL_QUEUE_FULL';
      err.publicMessage =
        "⏳ Le serveur IA local est actuellement saturé (file d'attente pleine). Réessaie dans quelques secondes ou configure `/set apikey`.";
      return Promise.reject(err);
    }

    const waitMs =
      overrideWaitMs !== undefined && Number.isFinite(overrideWaitMs) && overrideWaitMs > 0
        ? Math.floor(overrideWaitMs)
        : safeDefaultWaitMs;

    return new Promise((resolve, reject) => {
      const entry = {
        taskFn,
        resolve,
        reject,
        settled: false,
        timer: null,
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
        const err = new Error("Delai d'attente depasse dans la file du serveur IA local.");
        err.status = 503;
        err.code = 'LOCAL_QUEUE_TIMEOUT';
        err.publicMessage =
          "⏳ Temps d'attente dépassé dans la file du serveur IA local. Réessaie dans un instant ou configure `/set apikey`.";
        reject(err);
      }, waitMs);
      entry.timer.unref?.();
      queue.push(entry);
    });
  }

  function getStatus() {
    return {
      active,
      queued: queue.length,
      maxConcurrent: safeMaxConcurrent,
      maxQueue: safeMaxQueue,
    };
  }

  function reset() {
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry) {
        entry.settled = true;
        clearTimeout(entry.timer);
        const err = new Error('File d attente LLM locale reinitialisee.');
        err.status = 503;
        err.code = 'LOCAL_QUEUE_RESET';
        entry.reject(err);
      }
    }
    active = 0;
  }

  return { run, getStatus, reset };
}

const defaultLocalQueue = createLocalLlmQueue();

const LOCAL_MODELS = {
  chat: process.env.LLM_CHAT_MODEL || 'gemma3:1B',
  agent: process.env.LLM_AGENT_MODEL || 'qwen2.5:3B',
};
const LOCAL_KEEP_ALIVE = process.env.LLM_KEEP_ALIVE || '15m';

function resolveLocalModel(localRole, explicitModel) {
  if (typeof explicitModel === 'string' && explicitModel.trim()) {
    return explicitModel.trim();
  }
  return localRole === 'agent' ? LOCAL_MODELS.agent : LOCAL_MODELS.chat;
}

function normalizeAlternatingMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];

  const systemParts = [];
  const alternating = [];

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').trim().toLowerCase();
    const content = msg.content === undefined || msg.content === null ? '' : String(msg.content);

    if (role === 'system') {
      const trimmed = content.trim();
      if (trimmed) systemParts.push(trimmed);
      continue;
    }

    if (role !== 'user' && role !== 'assistant') continue;
    if (role === 'assistant' && alternating.length === 0) continue;

    const prev = alternating[alternating.length - 1];
    if (prev && prev.role === role) {
      if (prev.content && content) {
        prev.content = prev.content + '\n\n' + content;
      } else if (content) {
        prev.content = content;
      }
    } else {
      alternating.push({ role, content });
    }
  }

  if (systemParts.length > 0) {
    return [{ role: 'system', content: systemParts.join('\n\n') }, ...alternating];
  }
  return alternating;
}

const NON_CHAT_MODEL_RE =
  /(embed|imagen|veo|omni|tts|whisper|audio|transcribe|moderation|dall-e|sora|realtime|aqa|image|robotics|computer-use|babbage|davinci|speech|live)/i;

const FALLBACK_REASONS = {
  QUOTA: 'limite de quota avec le modèle API personnalisé',
  HIGH_USAGE: 'impossible d\'utiliser le modèle API par fort usage',
  INVALID_KEY: 'clé API incorrecte, merci de reconfigurer la clé API',
  MODEL_NOT_FOUND: 'modèle API ou endpoint introuvable (utilise /apikey)',
  TIMEOUT: 'délai de réponse dépassé sur le modèle API',
  NETWORK: 'erreur réseau vers le serveur API',
};

const QUOTA_RE =
  /(quota|rate[\s_-]*limit|resource_exhausted|insufficient_quota|too many requests|limit exceeded|tokens per minute|requests per minute|credit balance|billing)/i;
const HIGH_USAGE_RE =
  /(high demand|overload|capacity|too busy|busy|temporarily unavailable|spikes in demand|try again later|server is overloaded)/i;
const INVALID_KEY_RE =
  /(api[\s_-]*key.*(invalid|not valid|expired|missing|incorrect|revoked)|invalid[\s_-]*api[\s_-]*key|incorrect[\s_-]*api[\s_-]*key|api_key_invalid|authentication|unauthenticated|permission_denied)/i;

function classifyApiError(err, status) {
  const apiMsg = String(err?.apiMessage || err?.message || '');

  if (
    status === 429 ||
    (typeof status === 'number' && status >= 400 && status < 500 && QUOTA_RE.test(apiMsg))
  ) {
    return FALLBACK_REASONS.QUOTA;
  }
  if (
    status === 401 ||
    status === 403 ||
    (status === 400 && INVALID_KEY_RE.test(apiMsg))
  ) {
    return FALLBACK_REASONS.INVALID_KEY;
  }
  if (
    status === 503 ||
    status === 529 ||
    (typeof status === 'number' && status >= 500 && HIGH_USAGE_RE.test(apiMsg))
  ) {
    return FALLBACK_REASONS.HIGH_USAGE;
  }
  if (status === 404) return FALLBACK_REASONS.MODEL_NOT_FOUND;
  if (typeof status === 'number' && status >= 500) {
    return 'erreur serveur API (' + status + ')';
  }
  if (typeof status === 'number' && status >= 400) {
    return 'erreur API (HTTP ' + status + ')';
  }
  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return FALLBACK_REASONS.TIMEOUT;
  }
  return FALLBACK_REASONS.NETWORK;
}

function extractSafeApiErrorMessage(rawText, apiKey) {
  if (!rawText || typeof rawText !== 'string') return '';

  let message = '';
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed) && parsed[0]?.error?.message) {
        message = String(parsed[0].error.message);
      } else if (parsed.error?.message) {
        message = String(parsed.error.message);
      } else if (parsed.message) {
        message = String(parsed.message);
      }
    }
  } catch {
    message = rawText;
  }

  if (!message) {
    message = rawText;
  }

  if (apiKey && typeof apiKey === 'string') {
    message = message.split(apiKey).join('[REDACTED]');
  }

  return message.replace(/\s+/g, ' ').trim().slice(0, 180);
}

async function readResponseTextWithLimit(res, maxBytes) {
  const contentLengthHeader = res?.headers?.get?.('content-length');
  if (contentLengthHeader) {
    const declaredLen = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch {
        // Ignore body cancel failure
      }
      const err = new Error('Reponse HTTP trop volumineuse (' + declaredLen + ' octets).');
      err.apiMessage = 'Réponse serveur trop volumineuse';
      err.code = 'RESPONSE_TOO_LARGE';
      err.byteLength = declaredLen;
      throw err;
    }
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        const buf = Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore reader cancel failure
          }
          const err = new Error('Reponse HTTP trop volumineuse (> ' + maxBytes + ' octets).');
          err.apiMessage = 'Réponse serveur trop volumineuse';
          err.code = 'RESPONSE_TOO_LARGE';
          err.byteLength = totalBytes;
          throw err;
        }
        chunks.push(buf);
      }
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  if (typeof res?.text === 'function') {
    const text = await res.text();
    const byteLen = Buffer.byteLength(text, 'utf8');
    if (byteLen > maxBytes) {
      const err = new Error('Reponse HTTP trop volumineuse (' + byteLen + ' octets).');
      err.apiMessage = 'Réponse serveur trop volumineuse';
      err.code = 'RESPONSE_TOO_LARGE';
      err.byteLength = byteLen;
      throw err;
    }
    return text;
  }

  return null;
}

async function callOpenAICompatible({
  url,
  apiKey,
  model,
  messages,
  maxTokens,
  temperature,
  timeoutMs,
  fetchFn,
  dispatcher,
}) {
  const endpoint = String(url).replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = 'Bearer ' + apiKey;
  }

  const body = {
    messages,
    stream: false,
  };
  if (maxTokens !== undefined && maxTokens !== null) {
    body.max_tokens = maxTokens;
  }
  if (temperature !== undefined && temperature !== null) {
    body.temperature = temperature;
  }
  if (model) {
    body.model = model;
  }

  const fetchOptions = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    redirect: 'error',
  };
  if (dispatcher) {
    fetchOptions.dispatcher = dispatcher;
  }
  if (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
    fetchOptions.signal = AbortSignal.timeout(timeoutMs);
  }

  const startedAt = Date.now();
  const res = await fetchFn(endpoint, fetchOptions);

  if (!res.ok) {
    const errText = await readResponseTextWithLimit(res, MAX_LLM_ERROR_BYTES).catch(() => '');
    const apiMessage = extractSafeApiErrorMessage(errText || '', apiKey);
    const err = new Error('LLM HTTP ' + res.status + (apiMessage ? ': ' + apiMessage : ''));
    err.status = res.status;
    err.apiMessage = apiMessage;
    err.responseHeaders = res.headers || null;
    throw err;
  }

  const rawText = await readResponseTextWithLimit(res, MAX_LLM_RESPONSE_BYTES);
  const data = rawText !== null ? JSON.parse(rawText) : await res.json();
  const elapsedMs = Date.now() - startedAt;

  const content = data.choices?.[0]?.message?.content ?? '';
  const usage = data.usage || {};
  const timings = data.timings || {};

  return {
    content,
    headers: res.headers || null,
    stats: {
      model: data.model || model || null,
      elapsedMs,
      promptTokens: usage.prompt_tokens ?? timings.prompt_n ?? null,
      completionTokens: usage.completion_tokens ?? timings.predicted_n ?? null,
      totalTokens: usage.total_tokens ?? null,
      tokensPerSecond: timings.predicted_per_second ?? null,
    },
  };
}

async function assertSafeCustomEndpoint(userConfig, { fetchFn, lookupFn } = {}) {
  if (!userConfig || userConfig.provider !== 'custom') return null;
  if (fetchFn && !lookupFn) return null;
  const check = await validateCustomUrlDns(userConfig.baseUrl, { lookupFn });
  if (!check.ok) {
    const err = new Error(check.error);
    err.apiMessage = check.error;
    throw err;
  }
  return check;
}

async function withPinnedCustomFetch(
  userConfig,
  { fetchFn, lookupFn, undiciImpl } = {},
  runner
) {
  const endpointCheck = await assertSafeCustomEndpoint(userConfig, { fetchFn, lookupFn });
  if (fetchFn || !userConfig || userConfig.provider !== 'custom') {
    return runner(fetchFn || fetch, undefined);
  }

  if (!endpointCheck?.addresses?.length) {
    const err = new Error(
      'Impossible de resoudre une adresse IP publique valide pour l URL personnalisee.'
    );
    err.apiMessage = 'Impossible de résoudre une adresse IP publique valide pour l’URL personnalisée.';
    throw err;
  }

  const undiciMod = undiciImpl !== undefined ? undiciImpl : undici;
  if (!undiciMod?.Agent || !undiciMod?.fetch) {
    const err = new Error(
      'Protection anti-SSRF (DNS pinning undici) indisponible : requete vers fournisseur personnalise bloquee par securite.'
    );
    err.apiMessage = 'Protection anti-SSRF indisponible pour fournisseur personnalisé';
    throw err;
  }

  const expectedHost = new URL(userConfig.baseUrl).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const pinnedAddresses = endpointCheck.addresses;
  const agent = new undiciMod.Agent({
    connect: {
      lookup(hostname, options, callback) {
        const cleanHost = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
        if (cleanHost !== expectedHost) {
          callback(new Error('Hote inattendu lors de la connexion DNS epinglee.'));
          return;
        }
        if (options && options.all) {
          callback(null, pinnedAddresses);
          return;
        }
        callback(null, pinnedAddresses[0].address, pinnedAddresses[0].family);
      },
    },
  });

  try {
    return await runner(undiciMod.fetch, agent);
  } finally {
    await agent.close().catch(() => {});
  }
}

async function listAvailableModels(
  userConfig,
  { timeoutMs = 10_000, fetchFn, lookupFn } = {}
) {
  if (!userConfig || !userConfig.baseUrl || !userConfig.apiKey) {
    return { ok: false, status: null, error: 'Configuration API incomplete.' };
  }

  if (userConfig.provider === 'gemini') {
    return gemini.listGeminiModels(userConfig, {
      timeoutMs,
      fetchFn: fetchFn || fetch,
      readResponseTextWithLimit,
      extractSafeApiErrorMessage,
      maxResponseBytes: MAX_LLM_RESPONSE_BYTES,
      maxErrorBytes: MAX_LLM_ERROR_BYTES,
      classifyApiError,
    });
  }

  const endpoint = String(userConfig.baseUrl).replace(/\/+$/, '') + '/models';

  try {
    return await withPinnedCustomFetch(userConfig, { fetchFn, lookupFn }, async (fetchImpl, dispatcher) => {
      const fetchOptions = {
        method: 'GET',
        headers: {
          Authorization: 'Bearer ' + userConfig.apiKey,
        },
        redirect: 'error',
      };
      if (dispatcher) {
        fetchOptions.dispatcher = dispatcher;
      }
      if (timeoutMs > 0 && typeof AbortSignal?.timeout === 'function') {
        fetchOptions.signal = AbortSignal.timeout(timeoutMs);
      }

      const res = await fetchImpl(endpoint, fetchOptions);
      if (!res.ok) {
        const errText = await readResponseTextWithLimit(res, MAX_LLM_ERROR_BYTES).catch(() => '');
        return {
          ok: false,
          status: res.status,
          error: extractSafeApiErrorMessage(errText || '', userConfig.apiKey),
        };
      }

      const rawText = await readResponseTextWithLimit(res, MAX_LLM_RESPONSE_BYTES);
      const data = rawText !== null ? JSON.parse(rawText) : await res.json();
      const rawList = Array.isArray(data?.data)
        ? data.data
        : Array.isArray(data?.models)
          ? data.models
          : [];

      const seen = new Set();
      const models = [];
      for (const item of rawList) {
        const rawId = typeof item === 'string' ? item : item?.id || item?.name || '';
        const id = String(rawId).replace(/^models\//i, '').trim();
        if (id && !seen.has(id)) {
          seen.add(id);
          models.push(id);
        }
      }

      return { ok: true, models };
    });
  } catch (err) {
    return {
      ok: false,
      status: err?.status || null,
      error: err?.apiMessage || classifyApiError(err, err?.status),
    };
  }
}

function rankWithPriorityList(list, preferredIds, patternRe) {
  const ordered = [];
  const seen = new Set();

  for (const pref of preferredIds) {
    if (list.includes(pref) && !seen.has(pref)) {
      seen.add(pref);
      ordered.push(pref);
    }
  }

  if (patternRe) {
    for (const id of list) {
      if (patternRe.test(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
  }

  for (const id of list) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  }

  return ordered;
}

function scoreGeminiModel(id) {
  return gemini.scoreGeminiModel(id);
}

function pickCandidateModels(provider, modelIds) {
  const unique = [];
  const seen = new Set();
  for (const raw of Array.isArray(modelIds) ? modelIds : []) {
    const id = String(raw || '').trim();
    if (id && !seen.has(id) && !NON_CHAT_MODEL_RE.test(id)) {
      seen.add(id);
      unique.push(id);
    }
  }

  if (provider === 'gemini') {
    const geminiOnly = unique.filter((id) => /gemini/i.test(id));
    const pool = geminiOnly.length > 0 ? geminiOnly : unique;
    return [...pool].sort((a, b) => scoreGeminiModel(b) - scoreGeminiModel(a));
  }

  if (provider === 'openai') {
    return rankWithPriorityList(
      unique,
      ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-5-mini', 'gpt-4o', 'gpt-4.1'],
      /^gpt-/i
    );
  }

  if (provider === 'groq') {
    return rankWithPriorityList(
      unique,
      ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
      /(llama|qwen)/i
    );
  }

  if (provider === 'mistral') {
    return rankWithPriorityList(
      unique,
      ['mistral-small-latest', 'mistral-medium-latest'],
      /^mistral-/i
    );
  }

  return unique;
}

async function testUserConfig(userConfig, { timeoutMs = 15_000, fetchFn, lookupFn } = {}) {
  if (userConfig && userConfig.provider === 'gemini') {
    return gemini.testGeminiConfig(userConfig, {
      timeoutMs,
      fetchFn: fetchFn || fetch,
      classifyApiError,
      readResponseTextWithLimit,
      extractSafeApiErrorMessage,
      maxResponseBytes: MAX_LLM_RESPONSE_BYTES,
      maxErrorBytes: MAX_LLM_ERROR_BYTES,
    });
  }

  try {
    const res = await withPinnedCustomFetch(
      userConfig,
      { fetchFn, lookupFn },
      (fetchImpl, dispatcher) =>
        callOpenAICompatible({
          url: userConfig.baseUrl,
          apiKey: userConfig.apiKey,
          model: userConfig.model,
          messages: [{ role: 'user', content: 'Reply OK' }],
          maxTokens: 256,
          temperature: undefined,
          timeoutMs,
          fetchFn: fetchImpl,
          dispatcher,
        })
    );
    return {
      ok: true,
      model: res.stats.model || userConfig.model,
      elapsedMs: res.stats.elapsedMs,
    };
  } catch (err) {
    return {
      ok: false,
      status: err?.status || null,
      reason: classifyApiError(err, err?.status),
      apiMessage: err?.apiMessage || '',
    };
  }
}

async function verifyAndResolveModel(
  userConfig,
  { allowAutoPick = true, timeoutMs = 15_000, fetchFn, lookupFn } = {}
) {
  const first = await testUserConfig(userConfig, { timeoutMs, fetchFn, lookupFn });

  if (first.ok) {
    return {
      ok: true,
      model: userConfig.model,
      elapsedMs: first.elapsedMs,
      autoSelected: false,
    };
  }

  if (first.status === 404) {
    const list = await listAvailableModels(userConfig, {
      timeoutMs: Math.min(timeoutMs, 10_000),
      fetchFn,
      lookupFn,
    });
    const candidates = list.ok
      ? pickCandidateModels(userConfig.provider, list.models).filter(
          (m) => m !== userConfig.model
        )
      : [];

    const attemptErrors = [];
    if (allowAutoPick) {
      for (const candidate of candidates.slice(0, 4)) {
        const attempt = await testUserConfig(
          { ...userConfig, model: candidate },
          { timeoutMs: Math.min(timeoutMs, 12_000), fetchFn, lookupFn }
        );
        if (attempt.ok) {
          return {
            ok: true,
            model: candidate,
            previousModel: userConfig.model,
            elapsedMs: attempt.elapsedMs,
            autoSelected: true,
          };
        }
        attemptErrors.push(
          candidate +
            ': ' +
            attempt.reason +
            (attempt.apiMessage ? ' (' + attempt.apiMessage + ')' : '')
        );
      }
    }

    if (attemptErrors.length > 0) {
      console.warn(
        '[llm] Auto-selection echec (' +
          userConfig.label +
          ') : ' +
          attemptErrors.join(' | ')
      );
    }

    return {
      ok: false,
      status: 404,
      reason: first.reason,
      apiMessage: first.apiMessage,
      suggestedModels: candidates.slice(0, 8),
      attemptErrors,
    };
  }

  return {
    ok: false,
    status: first.status,
    reason: first.reason,
    apiMessage: first.apiMessage,
    suggestedModels: [],
  };
}

async function chat(messages, options = {}) {
  const fetchImpl = options.fetchFn || fetch;
  const userConfig = options.userConfig || null;
  const resolvedMaxTokens = options.maxTokens ?? 512;
  const resolvedTemperature = options.temperature ?? 0.7;
  const localRole = options.localRole || 'chat';
  const localModel = resolveLocalModel(localRole, options.localModel);

  async function invokeLocalLLM(fallbackMeta = null) {
    const normalizedMessages = normalizeAlternatingMessages(messages);
    const localApiKey = (process.env.LLM_API_KEY || '').trim() || undefined;
    const localTimeoutMs =
      options.localTimeoutMs !== undefined ? options.localTimeoutMs : DEFAULT_LOCAL_TIMEOUT_MS;
    const queue = options.localQueue || defaultLocalQueue;
    const execLocalCall = () =>
      callOpenAICompatible({
        url: LLM_URL + '/v1',
        apiKey: localApiKey,
        model: localModel,
        messages: normalizedMessages,
        maxTokens: resolvedMaxTokens,
        temperature: resolvedTemperature,
        timeoutMs: localTimeoutMs,
        fetchFn: fetchImpl,
      });
    const localRes =
      options.bypassLocalQueue === true
        ? await execLocalCall()
        : await queue.run(execLocalCall, { maxWaitMs: options.localQueueWaitMs });

    const baseStats = {
      ...localRes.stats,
      model: localRes.stats.model || localModel,
      localRole,
      keepAlive: LOCAL_KEEP_ALIVE,
    };

    if (fallbackMeta) {
      const fallbackStats = {
        ...baseStats,
        source: 'local_fallback',
        provider: 'IA locale',
        fallbackProvider: fallbackMeta.providerLabel || 'API',
        fallbackReason: fallbackMeta.reason,
      };
      if (Array.isArray(fallbackMeta.cascadePath) && fallbackMeta.cascadePath.length > 0) {
        fallbackStats.cascadePath = fallbackMeta.cascadePath;
      }
      return {
        content: localRes.content,
        stats: fallbackStats,
      };
    }

    return {
      content: localRes.content,
      stats: {
        ...baseStats,
        source: 'local',
        provider: 'IA locale',
      },
    };
  }

  if (userConfig && userConfig.decryptFailed) {
    console.warn(
      '[llm] Cle API impossible a dechiffrer (' +
        (userConfig.label || 'API') +
        ') -> bascule sur IA locale'
    );
    return invokeLocalLLM({
      reason: FALLBACK_REASONS.INVALID_KEY,
      providerLabel: userConfig.label,
    });
  }

  if (userConfig && userConfig.baseUrl && userConfig.apiKey) {
    if (userConfig.provider === 'gemini') {
      try {
        const gemRes = await gemini.chatWithCascade(messages, {
          userConfig,
          maxTokens: resolvedMaxTokens,
          temperature: resolvedTemperature,
          localRole,
          userId: options.userId || userConfig.userId || null,
          timeoutMs: options.timeoutMs ?? 25_000,
          fetchFn: options.fetchFn || fetch,
          sleepFn: options.sleepFn,
          nowFn: options.nowFn,
          randomFn: options.randomFn,
          classifyApiError,
          readResponseTextWithLimit,
          extractSafeApiErrorMessage,
          maxResponseBytes: MAX_LLM_RESPONSE_BYTES,
          maxErrorBytes: MAX_LLM_ERROR_BYTES,
        });

        if (gemRes.stats?.cascade) {
          console.warn(
            '[llm] Cascade Gemini : ' +
              gemRes.stats.cascade.path.join(' -> ') +
              ' (' +
              gemRes.stats.cascade.reason +
              ')'
          );
        }

        return gemRes;
      } catch (err) {
        const reason = err?.primaryReason || classifyApiError(err, err?.status);
        const cascadeInfo =
          Array.isArray(err?.cascadePath) && err.cascadePath.length > 1
            ? ', cascade=' + err.cascadePath.join('->')
            : '';
        console.warn(
          '[llm] Echec API Gemini (' +
            userConfig.label +
            ', modele ' +
            userConfig.model +
            cascadeInfo +
            ') : ' +
            reason +
            (err?.apiMessage ? ' | ' + err.apiMessage : '') +
            ' -> bascule sur IA locale'
        );

        return invokeLocalLLM({
          reason,
          providerLabel: userConfig.label,
          cascadePath: Array.isArray(err?.cascadePath) ? err.cascadePath : null,
        });
      }
    }

    const trackingUserId = options.userId || userConfig.userId || null;

    try {
      const ext = await withPinnedCustomFetch(
        userConfig,
        { fetchFn: options.fetchFn, lookupFn: options.lookupFn },
        (effectiveFetch, dispatcher) =>
          callOpenAICompatible({
            url: userConfig.baseUrl,
            apiKey: userConfig.apiKey,
            model: userConfig.model,
            messages,
            maxTokens: resolvedMaxTokens,
            temperature: resolvedTemperature,
            timeoutMs: options.timeoutMs ?? 25_000,
            fetchFn: effectiveFetch,
            dispatcher,
          })
      );

      if (trackingUserId) {
        apiUsage.recordApiCall({
          userId: trackingUserId,
          provider: userConfig.provider,
          model: ext.stats.model || userConfig.model,
          ok: true,
          statusCode: 200,
          stats: ext.stats,
          headers: ext.headers || null,
        });
      }

      return {
        content: ext.content,
        stats: {
          ...ext.stats,
          model: ext.stats.model || userConfig.model,
          source: 'api',
          provider: userConfig.label,
        },
      };
    } catch (err) {
      if (trackingUserId) {
        apiUsage.recordApiCall({
          userId: trackingUserId,
          provider: userConfig.provider,
          model: userConfig.model,
          ok: false,
          statusCode: err?.status ?? null,
          headers: err?.responseHeaders ?? null,
        });
      }
      const reason = classifyApiError(err, err?.status);
      console.warn(
        '[llm] Echec API externe (' +
          userConfig.label +
          ', modele ' +
          userConfig.model +
          ') : ' +
          reason +
          (err?.apiMessage ? ' | ' + err.apiMessage : '') +
          ' -> bascule sur IA locale'
      );

      return invokeLocalLLM({
        reason,
        providerLabel: userConfig.label,
      });
    }
  }

  return invokeLocalLLM(null);
}

module.exports = {
  LOCAL_MODELS,
  LOCAL_KEEP_ALIVE,
  MAX_LLM_RESPONSE_BYTES,
  MAX_LLM_ERROR_BYTES,
  DEFAULT_LOCAL_TIMEOUT_MS,
  FALLBACK_REASONS,
  resolveLocalModel,
  normalizeAlternatingMessages,
  readResponseTextWithLimit,
  withPinnedCustomFetch,
  createLocalLlmQueue,
  defaultLocalQueue,
  chat,
  classifyApiError,
  extractSafeApiErrorMessage,
  listAvailableModels,
  pickCandidateModels,
  testUserConfig,
  verifyAndResolveModel,
  buildGeminiCascadeChain: gemini.buildGeminiCascadeChain,
  clearGeminiCooldowns: gemini.clearCooldowns,
};
