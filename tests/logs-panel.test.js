const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { ComponentType, MessageFlags, PermissionFlagsBits } = require('discord.js');

const logsPanel = require('../src/discord/logs-panel');
const actionLogs = require('../src/discord/action-logs');
const { handleInteraction, logsRateLimit } = require('../src/discord/commands');
const uiV2 = require('../src/discord/ui-v2');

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
    if (
      plain.type === ComponentType.StringSelect ||
      plain.type === ComponentType.ChannelSelect
    ) {
      menus.push(plain);
    }
    if (Array.isArray(plain.components)) {
      plain.components.forEach(walk);
    }
  };
  for (const c of payload.components || []) walk(c);
  return menus;
}

function createMockGuild({ id, name = 'Logs Test Guild' }) {
  const channelsCache = new Map();
  return {
    id,
    name,
    channels: {
      cache: channelsCache,
      async fetch(cid) {
        return channelsCache.get(cid) || null;
      },
    },
  };
}

function createMockChannel({
  id,
  name,
  perms = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ManageWebhooks,
  ],
}) {
  return {
    id,
    name,
    type: 0,
    isTextBased: () => true,
    permissionsFor() {
      return {
        has: (flag) => perms.includes(flag),
      };
    },
    async send() {
      return { id: 'msg-1' };
    },
    async fetchWebhooks() {
      return new Map();
    },
    async createWebhook() {
      return { id: 'wh-1', url: 'https://discord.com/api/webhooks/1/tok', send: async () => ({}) };
    },
  };
}

function createMockMember(perms = [PermissionFlagsBits.ManageGuild]) {
  return {
    permissions: {
      has: (flag) => perms.includes(flag),
    },
  };
}

describe('Panneau interactif Components V2 /logs (logs-panel.js)', () => {
  const touchedGuilds = [];

  afterEach(() => {
    logsRateLimit.clearAll();
    for (const gid of touchedGuilds.splice(0)) {
      actionLogs.resetLogs(gid);
    }
  });

  it('construit des panneaux V2 valides dans les etats : auto, salon, webhook, desactive, illisible', () => {
    const guild = createMockGuild({ id: 'lp-states-1' });
    const logsChan = createMockChannel({ id: 'c-auto', name: 'logs' });
    guild.channels.cache.set(logsChan.id, logsChan);
    const client = { user: { id: 'bot-1' } };

    const origGetStatus = actionLogs.getGuildLogStatus;
    try {
      // 1. Auto
      actionLogs.getGuildLogStatus = () => ({
        enabled: true,
        mode: 'auto',
        channelId: null,
        hasWebhook: false,
        maskedWebhookUrl: null,
        decryptError: false,
        updatedBy: null,
        updatedAt: null,
      });
      const autoPayload = logsPanel.buildLogsPanelPayload(guild, client, { ephemeral: true });
      assertValidV2Panel(autoPayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(autoPayload), /Détection automatique/);
      assert.equal(extractSelectMenus(autoPayload).length, 1);
      assert.deepEqual(
        uiV2.extractV2Buttons(autoPayload).map((b) => b.custom_id),
        ['logs:btn:webhook', 'logs:btn:test', 'logs:btn:toggle', 'logs:btn:refresh']
      );

      // 2. Channel
      actionLogs.getGuildLogStatus = () => ({
        enabled: true,
        mode: 'channel',
        channelId: 'c-auto',
        hasWebhook: false,
        maskedWebhookUrl: null,
        decryptError: false,
        updatedBy: 'u-1',
        updatedAt: new Date().toISOString(),
      });
      const chanPayload = logsPanel.buildLogsPanelPayload(guild, client, { ephemeral: false });
      assertValidV2Panel(chanPayload, { ephemeral: false });
      assert.match(uiV2.extractV2Text(chanPayload), /Salon configuré/);
      assert.deepEqual(
        uiV2.extractV2Buttons(chanPayload).map((b) => b.custom_id),
        [
          'logs:btn:webhook',
          'logs:btn:test',
          'logs:btn:toggle',
          'logs:btn:refresh',
          'logs:btn:reset',
        ]
      );

      // 3. Webhook
      actionLogs.getGuildLogStatus = () => ({
        enabled: true,
        mode: 'webhook',
        channelId: null,
        hasWebhook: true,
        maskedWebhookUrl: 'https://discord.com/api/webhooks/1234/••••abcd',
        decryptError: false,
        updatedBy: 'u-1',
        updatedAt: new Date().toISOString(),
      });
      const whPayload = logsPanel.buildLogsPanelPayload(guild, client, { ephemeral: true });
      assertValidV2Panel(whPayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(whPayload), /Webhook personnalisé chiffré/);

      // 4. Webhook illisible
      actionLogs.getGuildLogStatus = () => ({
        enabled: true,
        mode: 'webhook',
        channelId: null,
        hasWebhook: true,
        maskedWebhookUrl: null,
        decryptError: true,
        updatedBy: 'u-1',
        updatedAt: new Date().toISOString(),
      });
      const badWhPayload = logsPanel.buildLogsPanelPayload(guild, client, { ephemeral: true });
      assertValidV2Panel(badWhPayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(badWhPayload), /Webhook illisible/);

      // 5. Off
      actionLogs.getGuildLogStatus = () => ({
        enabled: false,
        mode: 'off',
        channelId: null,
        hasWebhook: false,
        maskedWebhookUrl: null,
        decryptError: false,
        updatedBy: 'u-1',
        updatedAt: new Date().toISOString(),
      });
      const offPayload = logsPanel.buildLogsPanelPayload(guild, client, { ephemeral: true });
      assertValidV2Panel(offPayload, { ephemeral: true });
      assert.match(uiV2.extractV2Text(offPayload), /Désactivé/);
      const testBtn = uiV2.extractV2Buttons(offPayload).find((b) => b.custom_id === 'logs:btn:test');
      assert.equal(testBtn.disabled, true);
    } finally {
      actionLogs.getGuildLogStatus = origGetStatus;
    }
  });

  it('gere le flux complet : /logs -> select salon -> modale webhook -> test -> toggle -> reset', async () => {
    const guildId = 'lp-flow-1';
    touchedGuilds.push(guildId);
    const guild = createMockGuild({ id: guildId });
    const chan = createMockChannel({ id: 'c-logs-1', name: 'audit-ia' });
    guild.channels.cache.set(chan.id, chan);
    const client = { user: { id: 'bot-1' } };
    const adminMember = createMockMember([PermissionFlagsBits.ManageGuild]);

    // 1. /logs
    const openReplies = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => true,
      commandName: 'set',
      options: { getSubcommand: () => 'logs' },
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async reply(p) {
        openReplies.push(p);
      },
    });
    assertValidV2Panel(openReplies[0], { ephemeral: true });

    // 2. Select channel
    const selectUpdates = [];
    await handleInteraction({
      isButton: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:select:channel',
      values: [chan.id],
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        selectUpdates.push(p);
      },
    });
    assertValidV2Panel(selectUpdates[0], { ephemeral: false });
    assert.match(uiV2.extractV2Text(selectUpdates[0]), /Salon de logs configuré/);
    assert.equal(actionLogs.getGuildLogStatus(guildId).channelId, chan.id);

    // 3. Click Webhook button -> Modal
    const modals = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:webhook',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async showModal(m) {
        modals.push(m);
      },
    });
    assert.equal(modals.length, 1);
    assert.equal(modals[0].data.custom_id, 'logs:modal:webhook');

    // 4. Submit valid webhook modal
    const modalReplies = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => true,
      isChatInputCommand: () => false,
      isFromMessage: () => true,
      customId: 'logs:modal:webhook',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      fields: {
        getTextInputValue: () =>
          'https://discord.com/api/webhooks/123456789012345678/validTokenValueXYZ',
      },
      async deferUpdate() {},
      async editReply(p) {
        modalReplies.push(p);
      },
    });
    assertValidV2Panel(modalReplies[0], { ephemeral: false });
    assert.match(uiV2.extractV2Text(modalReplies[0]), /Webhook chiffré enregistré/);
    assert.equal(actionLogs.getGuildLogStatus(guildId).mode, 'webhook');

    // 5. Toggle OFF then ON
    const toggleOffUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:toggle',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        toggleOffUpdates.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(toggleOffUpdates[0]), /Logs désactivés/);
    assert.equal(actionLogs.getGuildLogStatus(guildId).enabled, false);

    const toggleOnUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:toggle',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        toggleOnUpdates.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(toggleOnUpdates[0]), /Logs réactivés/);
    assert.equal(actionLogs.getGuildLogStatus(guildId).enabled, true);

    // 6. Test button (mock sendTestLog)
    const origSendTest = actionLogs.sendTestLog;
    try {
      actionLogs.sendTestLog = async () => ({
        ok: true,
        delivery: 'channel',
        channelId: chan.id,
      });
      const testReplies = [];
      await handleInteraction({
        isButton: () => true,
        isModalSubmit: () => false,
        isChatInputCommand: () => false,
        customId: 'logs:btn:test',
        guild,
        channel: chan,
        user: { id: 'admin-1' },
        member: adminMember,
        client,
        async deferUpdate() {},
        async editReply(p) {
          testReplies.push(p);
        },
      });
      assert.match(uiV2.extractV2Text(testReplies[0]), /Log de test envoyé/);
    } finally {
      actionLogs.sendTestLog = origSendTest;
    }

    // 7. Reset confirm flow
    const resetPromptUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:reset',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        resetPromptUpdates.push(p);
      },
    });
    assert.deepEqual(
      uiV2.extractV2Buttons(resetPromptUpdates[0]).map((b) => b.custom_id),
      ['logs:btn:reset_confirm', 'logs:btn:reset_cancel']
    );

    const resetDoneUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:reset_confirm',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        resetDoneUpdates.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(resetDoneUpdates[0]), /Configuration réinitialisée/);
  });

  it('refuse les clics composants sans ManageGuild', async () => {
    const guild = createMockGuild({ id: 'lp-perm-1' });
    const chan = createMockChannel({ id: 'c-1', name: 'general' });
    const nonAdmin = createMockMember([PermissionFlagsBits.SendMessages]);
    const replies = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'logs:btn:refresh',
      guild,
      channel: chan,
      user: { id: 'user-1' },
      member: nonAdmin,
      client: { user: { id: 'bot-1' } },
      async reply(p) {
        replies.push(p);
      },
    });
    assert.equal(replies.length, 1);
    assert.match(uiV2.extractV2Text(replies[0]), /ManageGuild/);
  });
});
