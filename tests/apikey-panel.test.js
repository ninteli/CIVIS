const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { ComponentType, MessageFlags } = require('discord.js');

const apiKeyPanel = require('../src/discord/apikey-panel');
const { handleInteraction, apiKeyRateLimit } = require('../src/discord/commands');
const uiV2 = require('../src/discord/ui-v2');
const userKeys = require('../src/agent/user-keys');
const apiUsage = require('../src/agent/api-usage');
const llm = require('../src/agent/llm');
const rateLimit = require('../src/agent/rate-limit');

function assertValidV2Panel(payload, { ephemeral = true } = {}) {
  assert.ok(payload && typeof payload === 'object');
  const expectedFlag = ephemeral ? uiV2.V2_EPHEMERAL_FLAGS : uiV2.V2_FLAG;
  assert.equal(payload.flags, expectedFlag);
  assert.equal(Boolean(payload.flags & MessageFlags.IsComponentsV2), true);
  assert.equal(Boolean(payload.flags & MessageFlags.Ephemeral), ephemeral);
  assert.equal(payload.content, undefined);
  assert.equal(payload.embeds, undefined);
  assert.ok(Array.isArray(payload.components) && payload.components.length >= 1);
  const firstPlain = uiV2.toPlainComponent(payload.components[0]);
  assert.equal(firstPlain.type, ComponentType.Container);

  const metrics = uiV2.estimateV2Metrics(payload);
  assert.ok(metrics.totalChars <= 4000, `Trop de caracteres V2: ${metrics.totalChars}`);
  assert.ok(metrics.totalComponents <= 40, `Trop de composants V2: ${metrics.totalComponents}`);
}

function extractSelectMenus(payload) {
  const menus = [];
  const walk = (node) => {
    const plain = uiV2.toPlainComponent(node);
    if (!plain || typeof plain !== 'object') return;
    if (plain.type === ComponentType.StringSelect) {
      menus.push(plain);
    }
    if (Array.isArray(plain.components)) {
      plain.components.forEach(walk);
    }
  };
  for (const c of payload.components || []) walk(c);
  return menus;
}

describe('Panneau interactif Components V2 /apikey (apikey-panel.js)', () => {
  const touchedUsers = [];

  afterEach(() => {
    apiKeyRateLimit.clearAll();
    apiKeyPanel.clearDetectedModelsCache();
    for (const uid of touchedUsers.splice(0)) {
      userKeys.clearUserConfig(uid);
    }
  });

  it('construit des panneaux V2 valides dans les etats : sans cle, Gemini, OpenAI, cle illisible', () => {
    const origGetStatus = userKeys.getUserStatus;
    const origGetConfig = userKeys.getUserConfig;
    try {
      // 1. Sans cle
      userKeys.getUserStatus = () => null;
      userKeys.getUserConfig = () => null;
      const nonePayload = apiKeyPanel.buildApiKeyPanelPayload('u-none', { ephemeral: true });
      assertValidV2Panel(nonePayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(nonePayload), /IA locale gratuite/);
      assert.equal(extractSelectMenus(nonePayload).length, 1);
      assert.deepEqual(
        uiV2.extractV2Buttons(nonePayload).map((b) => b.custom_id),
        ['apikey:btn:configure']
      );

      // 2. Gemini actif
      userKeys.getUserStatus = () => ({
        provider: 'gemini',
        label: 'Gemini (Google)',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-4-hydrogen',
        maskedKey: 'AIza...1234',
        updatedAt: new Date().toISOString(),
        geminiThinkingLevel: 'auto',
        geminiCascade: true,
      });
      userKeys.getUserConfig = () => ({ apiKey: 'AIzaTest1234' });
      const gemPayload = apiKeyPanel.buildApiKeyPanelPayload('u-gem', { ephemeral: false });
      assertValidV2Panel(gemPayload, { ephemeral: false });
      const gemText = uiV2.extractV2Text(gemPayload);
      assert.match(gemText, /Infrastructure Gemini/);
      assert.match(gemText, /gemini-4-hydrogen/);
      assert.match(gemText, /gemini-3\.8-flash/);
      assert.equal(extractSelectMenus(gemPayload).length, 3);
      assert.deepEqual(
        uiV2.extractV2Buttons(gemPayload).map((b) => b.custom_id),
        [
          'apikey:btn:configure',
          'apikey:btn:test',
          'apikey:btn:toggle_cascade',
          'apikey:btn:refresh',
          'apikey:btn:clear',
        ]
      );

      // 3. OpenAI actif (pas de section Gemini ni bouton cascade ni select thinking)
      userKeys.getUserStatus = () => ({
        provider: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        maskedKey: 'sk-t...9999',
        updatedAt: new Date().toISOString(),
      });
      const oaiPayload = apiKeyPanel.buildApiKeyPanelPayload('u-oai', { ephemeral: true });
      assertValidV2Panel(oaiPayload, { ephemeral: true });
      assert.equal(/Infrastructure Gemini/.test(uiV2.extractV2Text(oaiPayload)), false);
      assert.equal(extractSelectMenus(oaiPayload).length, 2);
      assert.deepEqual(
        uiV2.extractV2Buttons(oaiPayload).map((b) => b.custom_id),
        ['apikey:btn:configure', 'apikey:btn:test', 'apikey:btn:refresh', 'apikey:btn:clear']
      );

      // 4. Cle illisible
      userKeys.getUserConfig = () => null;
      const corruptPayload = apiKeyPanel.buildApiKeyPanelPayload('u-bad', { ephemeral: true });
      assertValidV2Panel(corruptPayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(corruptPayload), /Clé illisible/);
    } finally {
      userKeys.getUserStatus = origGetStatus;
      userKeys.getUserConfig = origGetConfig;
    }
  });

  it('gere le flux complet : /apikey -> select fournisseur -> modale -> verify + cache modeles -> modele -> thinking -> cascade -> clear', async () => {
    const uid = 'panel-flow-user-' + Date.now();
    touchedUsers.push(uid);

    const origVerify = llm.verifyAndResolveModel;
    const origList = llm.listAvailableModels;
    const localLimiter = rateLimit.createRateLimiter({ cooldownMs: 0 });

    llm.verifyAndResolveModel = async (cfg) => ({
      ok: true,
      model: cfg.model,
      elapsedMs: 42,
      autoSelected: false,
    });
    llm.listAvailableModels = async () => ({
      ok: true,
      models: ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-custom-test'],
    });

    try {
      // 1. /apikey ouvre le panel V2 ephemere
      let cmdReply = null;
      await handleInteraction({
        isButton: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        isChatInputCommand: () => true,
        commandName: 'set',
        options: { getSubcommand: () => 'apikey' },
        user: { id: uid },
        channel: { id: 'c-1' },
        reply: async (p) => {
          cmdReply = p;
        },
      });
      assertValidV2Panel(cmdReply, { ephemeral: true });

      // 2. Selecteur fournisseur -> ouvre la Modale correspondante
      let shownModal = null;
      await apiKeyPanel.handleApiKeySelect(
        {
          customId: 'apikey:select:provider',
          values: ['gemini'],
          user: { id: uid },
          showModal: async (m) => {
            shownModal = m.toJSON();
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assert.equal(shownModal.custom_id, 'apikey:modal:config:gemini');
      assert.equal(shownModal.components.length, 2);

      // Selecteur custom -> 3 champs dont URL
      let customModal = null;
      await apiKeyPanel.handleApiKeySelect(
        {
          customId: 'apikey:select:provider',
          values: ['custom'],
          user: { id: uid },
          showModal: async (m) => {
            customModal = m.toJSON();
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assert.equal(customModal.custom_id, 'apikey:modal:config:custom');
      assert.equal(customModal.components.length, 3);

      // 3. Soumission modale Gemini -> sauvegarde chiffree + verify + rafraichissement panel
      let modalDeferredUpdate = false;
      let modalEditReply = null;
      await apiKeyPanel.handleApiKeyModal(
        {
          customId: 'apikey:modal:config:gemini',
          user: { id: uid },
          isFromMessage: () => true,
          deferUpdate: async () => {
            modalDeferredUpdate = true;
          },
          editReply: async (p) => {
            modalEditReply = p;
          },
          fields: {
            getTextInputValue: (id) => {
              if (id === 'apikey_secret') return 'AIzaPanelSecret12345';
              if (id === 'apikey_model') return '';
              return '';
            },
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assert.equal(modalDeferredUpdate, true);
      assertValidV2Panel(modalEditReply, { ephemeral: false });
      const savedText = uiV2.extractV2Text(modalEditReply);
      assert.match(savedText, /Clé API enregistrée et vérifiée/);
      assert.match(savedText, /gemini-4-hydrogen/);
      assert.match(savedText, /42 ms/);

      // Le modele detecte sur le compte doit apparaitre dans le selecteur de modeles
      const modelMenu = extractSelectMenus(modalEditReply).find(
        (m) => m.custom_id === 'apikey:select:model'
      );
      assert.ok(modelMenu);
      assert.ok(modelMenu.options.some((o) => o.value === 'gemini-custom-test'));
      assert.ok(modelMenu.options.some((o) => o.value === '__custom__'));

      // 4. Selection d un modele dans le selecteur
      let modelEdit = null;
      await apiKeyPanel.handleApiKeySelect(
        {
          customId: 'apikey:select:model',
          values: ['gemini-3.5-flash-lite'],
          user: { id: uid },
          deferUpdate: async () => {},
          editReply: async (p) => {
            modelEdit = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(modelEdit, { ephemeral: false });
      assert.equal(userKeys.getUserStatus(uid).model, 'gemini-3.5-flash-lite');

      // Selection __custom__ -> ouvre modale modele personnalise
      let customModelModal = null;
      await apiKeyPanel.handleApiKeySelect(
        {
          customId: 'apikey:select:model',
          values: ['__custom__'],
          user: { id: uid },
          showModal: async (m) => {
            customModelModal = m.toJSON();
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assert.equal(customModelModal.custom_id, 'apikey:modal:model');

      // Soumission modale modele personnalise
      let customModelEdit = null;
      await apiKeyPanel.handleApiKeyModal(
        {
          customId: 'apikey:modal:model',
          user: { id: uid },
          isFromMessage: () => true,
          deferUpdate: async () => {},
          editReply: async (p) => {
            customModelEdit = p;
          },
          fields: {
            getTextInputValue: () => 'gemini-4-argon',
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(customModelEdit, { ephemeral: false });
      assert.equal(userKeys.getUserStatus(uid).model, 'gemini-4-argon');

      // 5. Selecteur thinking_level
      let thinkingEdit = null;
      await apiKeyPanel.handleApiKeySelect(
        {
          customId: 'apikey:select:thinking',
          values: ['medium'],
          user: { id: uid },
          deferUpdate: async () => {},
          editReply: async (p) => {
            thinkingEdit = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(thinkingEdit, { ephemeral: false });
      assert.equal(userKeys.getUserStatus(uid).geminiThinkingLevel, 'medium');

      // 6. Toggle cascade
      let cascadeEdit = null;
      await apiKeyPanel.handleApiKeyButton(
        {
          customId: 'apikey:btn:toggle_cascade',
          user: { id: uid },
          deferUpdate: async () => {},
          editReply: async (p) => {
            cascadeEdit = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(cascadeEdit, { ephemeral: false });
      assert.equal(userKeys.getUserStatus(uid).geminiCascade, false);
      assert.match(uiV2.extractV2Text(cascadeEdit), /Cascade Gemini désactivée/);

      // 7. Bouton Tester
      let testEdit = null;
      await apiKeyPanel.handleApiKeyButton(
        {
          customId: 'apikey:btn:test',
          user: { id: uid },
          deferUpdate: async () => {},
          editReply: async (p) => {
            testEdit = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(testEdit, { ephemeral: false });
      assert.match(uiV2.extractV2Text(testEdit), /Connexion API valide/);

      // 8. Bouton Supprimer -> confirmation -> annuler -> supprimer -> confirmer
      let confirmPrompt = null;
      await apiKeyPanel.handleApiKeyButton(
        {
          customId: 'apikey:btn:clear',
          user: { id: uid },
          update: async (p) => {
            confirmPrompt = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(confirmPrompt, { ephemeral: false });
      assert.deepEqual(
        uiV2.extractV2Buttons(confirmPrompt).map((b) => b.custom_id),
        ['apikey:btn:clear_confirm', 'apikey:btn:clear_cancel']
      );

      let cancelUpdate = null;
      await apiKeyPanel.handleApiKeyButton(
        {
          customId: 'apikey:btn:clear_cancel',
          user: { id: uid },
          update: async (p) => {
            cancelUpdate = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(cancelUpdate, { ephemeral: false });
      assert.ok(userKeys.getUserStatus(uid));

      let clearDone = null;
      await apiKeyPanel.handleApiKeyButton(
        {
          customId: 'apikey:btn:clear_confirm',
          user: { id: uid },
          update: async (p) => {
            clearDone = p;
          },
        },
        { apiKeyRateLimit: localLimiter }
      );
      assertValidV2Panel(clearDone, { ephemeral: false });
      assert.equal(userKeys.getUserStatus(uid), null);
      assert.match(uiV2.extractV2Text(clearDone), /Clé API supprimée/);
    } finally {
      llm.verifyAndResolveModel = origVerify;
      llm.listAvailableModels = origList;
    }
  });

  it('bloque les URL SSRF lors de la soumission de la modale Personnalise', async () => {
    const uid = 'panel-ssrf-user-' + Date.now();
    touchedUsers.push(uid);
    const localLimiter = rateLimit.createRateLimiter({ cooldownMs: 0 });

    let ssrfReply = null;
    await apiKeyPanel.handleApiKeyModal(
      {
        customId: 'apikey:modal:config:custom',
        user: { id: uid },
        isFromMessage: () => true,
        deferUpdate: async () => {},
        editReply: async (p) => {
          ssrfReply = p;
        },
        fields: {
          getTextInputValue: (id) => {
            if (id === 'apikey_secret') return 'sk-custom-12345678';
            if (id === 'apikey_model') return 'local-fake';
            if (id === 'apikey_url') return 'https://127.0.0.1/v1';
            return '';
          },
        },
      },
      { apiKeyRateLimit: localLimiter }
    );

    assertValidV2Panel(ssrfReply, { ephemeral: false });
    assert.match(uiV2.extractV2Text(ssrfReply), /URL personnalisée refusée/);
    assert.equal(userKeys.getUserStatus(uid), null);
  });

  it('affiche la section visuelle Quota & Consommation (jauge headers + suivi Gemini + bouton Actualiser)', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-panel-usage-'));
    apiUsage.setUsageFileForTests(path.join(tempDir, 'api-usage.json'));

    try {
      const uidOpenAi = 'panel-quota-openai-' + Date.now();
      const uidGemini = 'panel-quota-gemini-' + Date.now();
      touchedUsers.push(uidOpenAi, uidGemini);

      userKeys.setUserConfig(uidOpenAi, {
        provider: 'openai',
        apiKey: 'sk-quota-openai-123456',
      });
      apiUsage.recordApiCall({
        userId: uidOpenAi,
        provider: 'openai',
        model: 'gpt-4o-mini',
        ok: true,
        statusCode: 200,
        stats: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
        headers: new Headers({
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '70',
          'x-ratelimit-reset-requests': '15s',
        }),
      });

      const openaiPanel = apiKeyPanel.buildApiKeyPanelPayload(uidOpenAi);
      assertValidV2Panel(openaiPanel);
      const openaiText = uiV2.extractV2Text(openaiPanel);
      assert.match(openaiText, /📊 Quota & Consommation/);
      assert.match(openaiText, /🟩/);
      assert.match(openaiText, /70\/100/);
      assert.match(openaiText, /520/);

      let refreshedPayload = null;
      await apiKeyPanel.handleApiKeyButton({
        customId: 'apikey:btn:refresh',
        user: { id: uidOpenAi },
        update: async (p) => {
          refreshedPayload = p;
        },
      });
      assertValidV2Panel(refreshedPayload, { ephemeral: false });
      assert.match(uiV2.extractV2Text(refreshedPayload), /70\/100/);

      userKeys.setUserConfig(uidGemini, {
        provider: 'gemini',
        apiKey: 'AIzaQuotaGemini123456',
      });
      apiUsage.recordApiCall({
        userId: uidGemini,
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        ok: true,
        statusCode: 200,
        cascade: true,
        hadRateLimit: true,
        stats: { promptTokens: 300, completionTokens: 90, thoughtTokens: 40, totalTokens: 430 },
      });

      const geminiPanel = apiKeyPanel.buildApiKeyPanelPayload(uidGemini);
      assertValidV2Panel(geminiPanel);
      const geminiText = uiV2.extractV2Text(geminiPanel);
      assert.match(geminiText, /📊 Quota & Consommation/);
      assert.match(geminiText, /Google AI Studio/);
      assert.match(geminiText, /Cascade récente/);
      assert.match(geminiText, /réflexion 40/);
      assert.match(geminiText, /`1` cascade\(s\).*`1` erreur\(s\) quota/);
    } finally {
      apiUsage.setUsageFileForTests(null);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
