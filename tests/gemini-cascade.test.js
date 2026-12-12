const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const gemini = require('../src/agent/gemini');
const llm = require('../src/agent/llm');
const brain = require('../src/agent/brain');
const userKeys = require('../src/agent/user-keys');
const format = require('../src/discord/format');
const uiV2 = require('../src/discord/ui-v2');
const actionLogs = require('../src/discord/action-logs');

function jsonResponse(status, bodyObj, headersMap = {}) {
  const headers = {
    get(name) {
      const lower = String(name || '').toLowerCase();
      return Object.prototype.hasOwnProperty.call(headersMap, lower) ? headersMap[lower] : null;
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async text() {
      return JSON.stringify(bodyObj);
    },
    async json() {
      return bodyObj;
    },
  };
}

describe('Infrastructure Gemini native, retry et cascade modeles reduits', () => {
  afterEach(() => {
    gemini.clearCooldowns();
  });

  it('appelle /v1beta/interactions avec x-goog-api-key, store:false, system_instruction, steps multi-tours et extrait usage/texte hors thought', async () => {
    const calls = [];
    const res = await llm.chat(
      [
        { role: 'system', content: 'Regle 1' },
        { role: 'system', content: 'Regle 2' },
        { role: 'user', content: 'Bonjour' },
        { role: 'assistant', content: 'Salut !' },
        { role: 'user', content: 'Resume ?' },
      ],
      {
        maxTokens: 400,
        temperature: 0.4,
        localRole: 'chat',
        userConfig: {
          provider: 'gemini',
          label: 'Gemini (Google)',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
          model: 'gemini-4-hydrogen',
          apiKey: 'AIzaTestNative1234',
          geminiThinkingLevel: 'auto',
          geminiCascade: true,
        },
        fetchFn: async (url, opts) => {
          calls.push({ url, opts });
          return jsonResponse(200, {
            id: 'int_1',
            model: 'gemini-4-hydrogen',
            status: 'completed',
            steps: [
              { type: 'thought', content: [{ type: 'text', text: 'Raisonnement interne secret' }] },
              {
                type: 'model_output',
                content: [
                  { type: 'text', text: 'Reponse finale ' },
                  { type: 'text', text: 'propre.' },
                ],
              },
            ],
            usage: {
              total_input_tokens: 120,
              total_output_tokens: 35,
              total_thought_tokens: 18,
              total_cached_tokens: 64,
              total_tokens: 173,
            },
          });
        },
      }
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
    assert.equal(calls[0].url.includes('AIzaTestNative1234'), false);
    assert.equal(calls[0].opts.headers['x-goog-api-key'], 'AIzaTestNative1234');
    assert.equal(calls[0].opts.headers.Authorization, undefined);

    const payload = JSON.parse(calls[0].opts.body);
    assert.equal(payload.model, 'gemini-4-hydrogen');
    assert.equal(payload.store, false);
    assert.equal(payload.system_instruction, 'Regle 1\n\nRegle 2');
    assert.deepEqual(payload.input, [
      { type: 'user_input', content: [{ type: 'text', text: 'Bonjour' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'Salut !' }] },
      { type: 'user_input', content: [{ type: 'text', text: 'Resume ?' }] },
    ]);
    assert.equal(payload.generation_config.thinking_level, 'low');
    assert.equal(payload.generation_config.max_output_tokens, 1024);
    assert.equal(payload.generation_config.temperature, 0.4);

    assert.equal(res.content, 'Reponse finale propre.');
    assert.equal(res.stats.source, 'api');
    assert.equal(res.stats.transport, 'gemini-interactions');
    assert.equal(res.stats.promptTokens, 120);
    assert.equal(res.stats.completionTokens, 35);
    assert.equal(res.stats.thoughtTokens, 18);
    assert.equal(res.stats.cachedTokens, 64);
    assert.equal(res.stats.totalTokens, 173);
    assert.equal(res.stats.cascade, undefined);
  });

  it('resout thinking_level et le plancher max_output_tokens selon modele et role', () => {
    assert.equal(gemini.resolveGeminiThinkingLevel('gemini-4-hydrogen', 'auto', 'chat'), 'low');
    assert.equal(gemini.resolveGeminiThinkingLevel('gemini-4-hydrogen', 'auto', 'agent'), 'medium');
    assert.equal(
      gemini.resolveGeminiThinkingLevel('gemini-3.5-flash-lite', 'auto', 'chat'),
      'minimal'
    );
    assert.equal(gemini.resolveGeminiThinkingLevel('gemini-3.5-flash-lite', 'auto', 'agent'), 'low');
    // minimal demande sur Gemini 4 -> borne automatiquement a low pour eviter HTTP 400
    assert.equal(gemini.resolveGeminiThinkingLevel('gemini-4-hydrogen', 'minimal', 'chat'), 'low');
    // gemma-4-31b-it -> pas de thinking_level
    assert.equal(gemini.resolveGeminiThinkingLevel('gemma-4-31b-it', 'auto', 'chat'), undefined);
  });

  it('verifyAndResolveModel et listAvailableModels fonctionnent sur les endpoints natifs Gemini', async () => {
    const gemCfg = {
      provider: 'gemini',
      label: 'Gemini (Google)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
      apiKey: 'AIzaVerifyTest1234',
    };

    const autoRes = await llm.verifyAndResolveModel(gemCfg, {
      allowAutoPick: true,
      fetchFn: async (url, opts) => {
        if (url.includes('/models')) {
          assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=100');
          assert.equal(opts.headers['x-goog-api-key'], 'AIzaVerifyTest1234');
          return jsonResponse(200, {
            models: [
              { name: 'models/gemini-embedding-2', supportedGenerationMethods: ['embedContent'] },
              { name: 'models/imagen-3.0-generate-002', supportedGenerationMethods: ['predict'] },
              { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
            ],
          });
        }

        const body = JSON.parse(opts.body);
        assert.equal(body.generation_config.max_output_tokens, 256);
        assert.equal(Object.prototype.hasOwnProperty.call(body.generation_config, 'temperature'), false);
        if (body.model === 'gemini-2.5-flash') {
          return jsonResponse(404, { error: { message: 'Model not found' } });
        }
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK' }] }],
        });
      },
    });

    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.autoSelected, true);
    assert.equal(autoRes.previousModel, 'gemini-2.5-flash');
    assert.equal(autoRes.model, 'gemini-4-hydrogen');
  });

  it('effectue 1 retry court sur 503 puis reussit sans cascade, et court-circuite le sleep si Retry-After > 3s', async () => {
    const sleepDurations = [];
    let attempt = 0;
    const retryOkRes = await llm.chat([{ role: 'user', content: 'ping' }], {
      userConfig: {
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIzaRetryOk123456',
      },
      sleepFn: async (ms) => {
        sleepDurations.push(ms);
      },
      randomFn: () => 0.5,
      fetchFn: async (_url, opts) => {
        attempt += 1;
        const body = JSON.parse(opts.body);
        assert.equal(body.model, 'gemini-4-hydrogen');
        if (attempt === 1) {
          return jsonResponse(503, { error: { message: 'This model is currently experiencing high demand.' } });
        }
        return jsonResponse(200, {
          model: 'gemini-4-hydrogen',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Reussi apres retry' }] }],
        });
      },
    });

    assert.equal(attempt, 2);
    assert.deepEqual(sleepDurations, [900]);
    assert.equal(retryOkRes.content, 'Reussi apres retry');
    assert.equal(retryOkRes.stats.source, 'api');
    assert.equal(retryOkRes.stats.retried, true);
    assert.equal(retryOkRes.stats.cascade, undefined);

    // Retry-After: 30 (> 3s) -> cascade immediate sans attendre
    const longRetryModels = [];
    const longRetrySleeps = [];
    const immediateCascadeRes = await llm.chat([{ role: 'user', content: 'ping' }], {
      userConfig: {
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIzaLongRetryAfter1',
      },
      sleepFn: async (ms) => {
        longRetrySleeps.push(ms);
      },
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        longRetryModels.push(body.model);
        if (body.model === 'gemini-4-hydrogen') {
          return jsonResponse(
            429,
            { error: { message: 'Resource exhausted' } },
            { 'retry-after': '30' }
          );
        }
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK cascade' }] }],
        });
      },
    });

    assert.deepEqual(longRetrySleeps, []);
    assert.deepEqual(longRetryModels, ['gemini-4-hydrogen', 'gemini-3.8-flash']);
    assert.equal(immediateCascadeRes.stats.cascade.fromModel, 'gemini-4-hydrogen');
    assert.equal(immediateCascadeRes.stats.cascade.toModel, 'gemini-3.8-flash');
  });

  it('cascade vers modeles reduits sur surcharge persistante et applique le circuit-breaker 45s par cle API', async () => {
    let nowMs = 1_000_000;
    const calls1 = [];
    const cfgUser1 = {
      provider: 'gemini',
      label: 'Gemini (Google)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-4-hydrogen',
      apiKey: 'AIzaUserOneKey12345',
      geminiCascade: true,
    };

    const res1 = await llm.chat([{ role: 'user', content: 'salut' }], {
      userConfig: cfgUser1,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls1.push(body.model);
        if (body.model === 'gemini-4-hydrogen' || body.model === 'gemini-3.8-flash') {
          return jsonResponse(503, { error: { message: 'High demand' } });
        }
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Reponse Flash-Lite' }] }],
        });
      },
    });

    // 2 appels sur 4-hydrogen (initial + 1 retry), 1 sur 3.8-flash, 1 sur 3.5-flash-lite
    assert.deepEqual(calls1, [
      'gemini-4-hydrogen',
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ]);
    assert.equal(res1.content, 'Reponse Flash-Lite');
    assert.equal(res1.stats.source, 'api');
    assert.equal(res1.stats.model, 'gemini-3.5-flash-lite');
    assert.deepEqual(res1.stats.cascade.path, [
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
    ]);
    assert.equal(res1.stats.cascade.skippedPrimaryByCooldown, false);

    // 10s plus tard avec la MEME cle : 4-hydrogen et 3.8-flash sont en cooldown -> saut direct sur 3.5-flash-lite
    nowMs += 10_000;
    const calls2 = [];
    const res2 = await llm.chat([{ role: 'user', content: 'encore' }], {
      userConfig: cfgUser1,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls2.push(body.model);
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Direct cooldown' }] }],
        });
      },
    });

    assert.deepEqual(calls2, ['gemini-3.5-flash-lite']);
    assert.equal(res2.stats.cascade.skippedPrimaryByCooldown, true);
    assert.equal(res2.stats.cascade.fromModel, 'gemini-4-hydrogen');
    assert.equal(res2.stats.cascade.toModel, 'gemini-3.5-flash-lite');

    // Une AUTRE cle API n est PAS affectee par le cooldown de la premiere cle
    const callsOtherKey = [];
    const resOther = await llm.chat([{ role: 'user', content: 'autre user' }], {
      userConfig: { ...cfgUser1, apiKey: 'AIzaUserTwoKey99999' },
      nowFn: () => nowMs,
      sleepFn: async () => {},
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        callsOtherKey.push(body.model);
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'OK user 2' }] }],
        });
      },
    });
    assert.deepEqual(callsOtherKey, ['gemini-4-hydrogen']);
    assert.equal(resOther.stats.cascade, undefined);

    // Apres 46s, le cooldown de la premiere cle expire et 4-hydrogen est retente
    nowMs += 46_000;
    const calls3 = [];
    const res3 = await llm.chat([{ role: 'user', content: 'retour' }], {
      userConfig: cfgUser1,
      nowFn: () => nowMs,
      sleepFn: async () => {},
      fetchFn: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        calls3.push(body.model);
        return jsonResponse(200, {
          model: body.model,
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Retabli' }] }],
        });
      },
    });
    assert.deepEqual(calls3, ['gemini-4-hydrogen']);
    assert.equal(res3.stats.cascade, undefined);
  });

  it('respecte geminiCascade:false, stoppe sur 401/403 sans cascade, et bascule en local si toute la cascade echoue', async () => {
    // 1. geminiCascade: false -> 1 retry puis fallback local direct
    const noCascCalls = [];
    const noCascRes = await llm.chat([{ role: 'user', content: 'test' }], {
      userConfig: {
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIzaNoCascade12345',
        geminiCascade: false,
      },
      sleepFn: async () => {},
      fetchFn: async (url, opts) => {
        const body = JSON.parse(opts.body);
        noCascCalls.push({ url, model: body.model });
        if (url.includes('127.0.0.1:8080')) {
          return jsonResponse(200, {
            model: 'gemma3:1B',
            choices: [{ message: { content: 'Local direct' } }],
          });
        }
        return jsonResponse(503, { error: { message: 'High demand' } });
      },
    });
    assert.deepEqual(
      noCascCalls.map((c) => c.model),
      ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemma3:1B']
    );
    assert.equal(noCascRes.stats.source, 'local_fallback');
    assert.equal(noCascRes.stats.cascadePath, undefined);

    // 2. 401 -> 0 retry, 0 cascade, fallback local immediat INVALID_KEY
    const authCalls = [];
    const authRes = await llm.chat([{ role: 'user', content: 'test' }], {
      userConfig: {
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIzaBadKey12345678',
        geminiCascade: true,
      },
      sleepFn: async () => {},
      fetchFn: async (url, opts) => {
        const body = JSON.parse(opts.body);
        authCalls.push({ url, model: body.model });
        if (url.includes('127.0.0.1:8080')) {
          return jsonResponse(200, {
            model: 'gemma3:1B',
            choices: [{ message: { content: 'Local auth fallback' } }],
          });
        }
        return jsonResponse(401, { error: { message: 'API key not valid' } });
      },
    });
    assert.equal(authCalls.length, 2);
    assert.equal(authRes.stats.source, 'local_fallback');
    assert.equal(authRes.stats.fallbackReason, llm.FALLBACK_REASONS.INVALID_KEY);

    // 3. Cascade complete en echec -> fallback local avec cascadePath
    const fullFailRes = await llm.chat([{ role: 'user', content: 'test' }], {
      userConfig: {
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        apiKey: 'AIzaAllFail1234567',
        geminiCascade: true,
      },
      sleepFn: async () => {},
      fetchFn: async (url) => {
        if (url.includes('127.0.0.1:8080')) {
          return jsonResponse(200, {
            model: 'gemma3:1B',
            choices: [{ message: { content: 'Local final' } }],
          });
        }
        return jsonResponse(429, { error: { message: 'Quota exceeded' } });
      },
    });
    assert.equal(fullFailRes.stats.source, 'local_fallback');
    assert.deepEqual(fullFailRes.stats.cascadePath, [
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
  });

  it('n affecte jamais les autres providers (OpenAI/Groq) et conserve la retrocompatibilite AAD des anciennes cles Gemini', async () => {
    // OpenAI ne doit ni appeler /v1beta/interactions ni cascader
    const oaiCalls = [];
    const oaiRes = await llm.chat([{ role: 'user', content: 'hi' }], {
      userConfig: {
        provider: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-openai-123456',
      },
      fetchFn: async (url) => {
        oaiCalls.push(url);
        if (url.includes('127.0.0.1:8080')) {
          return jsonResponse(200, {
            model: 'gemma3:1B',
            choices: [{ message: { content: 'Local OAI fallback' } }],
          });
        }
        return jsonResponse(429, { error: { message: 'Rate limit' } });
      },
    });
    assert.deepEqual(oaiCalls, [
      'https://api.openai.com/v1/chat/completions',
      'http://127.0.0.1:8080/v1/chat/completions',
    ]);
    assert.equal(oaiRes.stats.source, 'local_fallback');

    // Retrocompatibilite AAD d un ancien enregistrement Gemini (.../v1beta/openai)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-gem-aad-'));
    try {
      const store = userKeys.createUserKeyStore(tmpDir);
      const legacyUrl = 'https://generativelanguage.googleapis.com/v1beta/openai';
      const uid = 'legacy-gem-user';
      const secretKey = 'AIzaLegacyKey123456789';
      const masterKeyPath = path.join(tmpDir, '.master.key');
      const masterKey = require('../src/agent/master-key').loadOrCreateFileMasterKey({
        keyPath: masterKeyPath,
      });

      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(`civis-user-key-v2:${uid}:gemini:${legacyUrl}`, 'utf8'));
      const enc = Buffer.concat([cipher.update(secretKey, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();

      fs.writeFileSync(
        path.join(tmpDir, 'user-keys.json'),
        JSON.stringify({
          [uid]: {
            provider: 'gemini',
            label: 'Gemini (Google)',
            baseUrl: legacyUrl,
            model: 'gemini-3.8-flash',
            maskedKey: 'AIza...6789',
            updatedAt: new Date().toISOString(),
            secret: {
              v: 2,
              iv: iv.toString('base64'),
              tag: tag.toString('base64'),
              data: enc.toString('base64'),
            },
          },
        })
      );

      const loaded = store.getUserConfig(uid);
      assert.equal(loaded.apiKey, secretKey);
      assert.equal(loaded.geminiThinkingLevel, 'auto');
      assert.equal(loaded.geminiCascade, true);

      const updOpt = store.updateUserGeminiOptions(uid, { thinkingLevel: 'low', cascade: false });
      assert.equal(updOpt.ok, true);
      const reloaded = store.getUserConfig(uid);
      assert.equal(reloaded.apiKey, secretKey);
      assert.equal(reloaded.geminiThinkingLevel, 'low');
      assert.equal(reloaded.geminiCascade, false);
      assert.equal(
        gemini.normalizeGeminiApiBase(reloaded.baseUrl),
        'https://generativelanguage.googleapis.com/v1beta'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('scoreGeminiModel place gemini-4-hydrogen en tete tout en gardant 3.8-flash devant 4-argon', () => {
    const ranked = llm.pickCandidateModels('gemini', [
      'gemini-4-argon',
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-4-hydrogen',
      'gemini-4-carbon',
    ]);
    assert.equal(ranked[0], 'gemini-4-hydrogen');
    assert.equal(ranked[1], 'gemini-3.8-flash');
    assert.equal(ranked[2], 'gemini-3.5-flash-lite');
    assert.equal(ranked[3], 'gemini-4-argon');
    assert.equal(ranked[4], 'gemini-4-carbon');
  });

  it('formate l avertissement de cascade sous les reponses V2, en debug, apres mergeFollowupStats et dans action-logs', () => {
    const cascadeStats = {
      source: 'api',
      provider: 'Gemini (Google)',
      model: 'gemini-3.5-flash-lite',
      elapsedMs: 320,
      promptTokens: 80,
      completionTokens: 20,
      thoughtTokens: 12,
      cachedTokens: 40,
      cascade: {
        fromModel: 'gemini-4-hydrogen',
        toModel: 'gemini-3.5-flash-lite',
        reason: "impossible d'utiliser le modèle API par fort usage",
        path: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
      },
    };

    const notice = format.buildFallbackNotice(cascadeStats);
    assert.match(notice, /-# ⚠️ Cascade Gemini :/);
    assert.match(notice, /`gemini-4-hydrogen` → `gemini-3\.8-flash` → `gemini-3\.5-flash-lite`/);
    assert.match(notice, /fort usage/);

    const replyPayload = format.buildChatReplyPayload({
      content: 'Voici la reponse.',
      stats: cascadeStats,
    });
    const text = uiV2.extractV2Text(replyPayload);
    assert.match(text, /Voici la reponse\./);
    assert.match(text, /-# ⚠️ Cascade Gemini :/);

    const debugPayload = format.buildChatReplyPayload({
      content: 'Reponse debug',
      stats: cascadeStats,
      question: 'Ma question',
      isDebug: true,
    });
    const debugText = uiV2.extractV2Text(debugPayload);
    assert.match(debugText, /cascade depuis gemini-4-hydrogen/);
    assert.match(debugText, /think `12`/);
    assert.match(debugText, /cache `40`/);
    assert.match(debugText, /-# ⚠️ Cascade Gemini :/);

    // mergeFollowupStats preserve cascade du premier appel si le second reussit sur API sans cascade
    const merged = brain.mergeFollowupStats(
      cascadeStats,
      { source: 'api', provider: 'Gemini (Google)', model: 'gemini-4-hydrogen', elapsedMs: 100 },
      420
    );
    assert.deepEqual(merged.cascade, cascadeStats.cascade);

    // action-logs affiche la trace de cascade
    const logText = actionLogs.buildAiInfoText(cascadeStats);
    assert.match(logText, /Cascade Gemini/);
    assert.match(logText, /cascade depuis gemini-4-hydrogen/);

    // Fallback local apres echec complet de cascade
    const localAfterCascadeNotice = format.buildFallbackNotice({
      source: 'local_fallback',
      fallbackProvider: 'Gemini (Google)',
      fallbackReason: llm.FALLBACK_REASONS.QUOTA,
      cascadePath: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    });
    assert.match(localAfterCascadeNotice, /Réponse via le modèle local/);
    assert.match(localAfterCascadeNotice, /cascade tentée : `gemini-4-hydrogen` → `gemini-3\.8-flash` → `gemini-3\.5-flash-lite`/);
  });
});
