const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { ComponentType, MessageFlags, PermissionFlagsBits } = require('discord.js');

const suggestionsPanel = require('../src/discord/suggestions-panel');
const auditSuggestions = require('../src/discord/audit-suggestions');
const { handleInteraction } = require('../src/discord/commands');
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

function createMockGuild({ id, name = 'Suggestions Test Guild', botPerms = [PermissionFlagsBits.ViewAuditLog, PermissionFlagsBits.SendMessages] }) {
  const channelsCache = new Map();
  return {
    id,
    name,
    members: {
      me: {
        permissions: {
          has: (flag) => botPerms.includes(flag),
        },
      },
    },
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
  perms = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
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
  };
}

function createMockMember(perms = [PermissionFlagsBits.ManageGuild]) {
  return {
    permissions: {
      has: (flag) => perms.includes(flag),
    },
  };
}

describe('Panneau interactif Components V2 /suggestions (suggestions-panel.js)', () => {
  const touchedGuilds = [];

  afterEach(() => {
    for (const gid of touchedGuilds.splice(0)) {
      auditSuggestions.resetGuildConfig(gid);
    }
  });

  it('construit des panneaux V2 valides dans les etats : desactive, actif, ViewAuditLog manquant, cooldown perso', async () => {
    const gid = 'sp-states-1';
    touchedGuilds.push(gid);
    const chan = createMockChannel({ id: 'c-sug', name: 'suggestions-ia' });
    const guild = createMockGuild({ id: gid });
    guild.channels.cache.set(chan.id, chan);
    const client = { user: { id: 'bot-1' } };

    // 1. Par defaut (desactive)
    const defaultPayload = await suggestionsPanel.buildSuggestionsPanelPayload(guild, client, {
      ephemeral: true,
    });
    assertValidV2Panel(defaultPayload, { ephemeral: true });
    assert.match(uiV2.extractV2Text(defaultPayload), /Désactivées/);
    assert.equal(extractSelectMenus(defaultPayload).length, 2);
    assert.deepEqual(
      uiV2.extractV2Buttons(defaultPayload).map((b) => b.custom_id),
      ['suggestions:btn:toggle', 'suggestions:btn:cooldown', 'suggestions:btn:refresh']
    );

    // 2. Actif avec cooldown personnalise (77s)
    auditSuggestions.setSuggestionChannel(gid, chan.id, 'admin-1');
    auditSuggestions.setCooldown(gid, 77, 'admin-1');
    const activePayload = await suggestionsPanel.buildSuggestionsPanelPayload(guild, client, {
      ephemeral: false,
    });
    assertValidV2Panel(activePayload, { ephemeral: false });
    const activeText = uiV2.extractV2Text(activePayload);
    assert.match(activeText, /Actives/);
    assert.match(activeText, /77s/);
    assert.match(activeText, /Accordée/);
    assert.deepEqual(
      uiV2.extractV2Buttons(activePayload).map((b) => b.custom_id),
      [
        'suggestions:btn:toggle',
        'suggestions:btn:cooldown',
        'suggestions:btn:refresh',
        'suggestions:btn:reset',
      ]
    );
    const cooldownMenu = extractSelectMenus(activePayload).find(
      (m) => m.custom_id === 'suggestions:select:cooldown'
    );
    assert.ok(cooldownMenu.options.some((o) => o.value === '77' && o.default === true));

    // 3. ViewAuditLog manquant
    const guildNoAudit = createMockGuild({
      id: gid,
      botPerms: [PermissionFlagsBits.SendMessages],
    });
    guildNoAudit.channels.cache.set(chan.id, chan);
    const noAuditPayload = await suggestionsPanel.buildSuggestionsPanelPayload(
      guildNoAudit,
      client,
      { ephemeral: true }
    );
    assertValidV2Panel(noAuditPayload, { ephemeral: true });
    assert.match(uiV2.extractV2Text(noAuditPayload), /Manquante/);
  });

  it('gere le flux complet : /suggestions -> select salon -> select cooldown -> modale cooldown -> toggle -> reset', async () => {
    const gid = 'sp-flow-1';
    touchedGuilds.push(gid);
    const chan = createMockChannel({ id: 'c-sug-flow', name: 'suggestions-ia' });
    const guild = createMockGuild({ id: gid });
    guild.channels.cache.set(chan.id, chan);
    const client = { user: { id: 'bot-1' } };
    const adminMember = createMockMember([PermissionFlagsBits.ManageGuild]);

    // 1. /suggestions
    const openReplies = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => true,
      commandName: 'set',
      options: { getSubcommand: () => 'suggestions' },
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
    const chanUpdates = [];
    await handleInteraction({
      isButton: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:select:channel',
      values: [chan.id],
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        chanUpdates.push(p);
      },
    });
    assertValidV2Panel(chanUpdates[0], { ephemeral: false });
    assert.match(uiV2.extractV2Text(chanUpdates[0]), /Salon des suggestions configuré/);
    assert.equal(auditSuggestions.getGuildConfig(gid).enabled, true);

    // 3. Select preset cooldown (120s)
    const cdUpdates = [];
    await handleInteraction({
      isButton: () => false,
      isStringSelectMenu: () => true,
      isChannelSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:select:cooldown',
      values: ['120'],
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        cdUpdates.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(cdUpdates[0]), /120s/);
    assert.equal(auditSuggestions.getGuildConfig(gid).cooldownSec, 120);

    // 4. Select __custom__ -> Modal
    const modals = [];
    await handleInteraction({
      isButton: () => false,
      isStringSelectMenu: () => true,
      isChannelSelectMenu: () => false,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:select:cooldown',
      values: [suggestionsPanel.CUSTOM_COOLDOWN_SENTINEL],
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
    assert.equal(modals[0].data.custom_id, 'suggestions:modal:cooldown');

    // 5. Submit invalid then valid cooldown modal
    const badCdReplies = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => true,
      isChatInputCommand: () => false,
      isFromMessage: () => true,
      customId: 'suggestions:modal:cooldown',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      fields: { getTextInputValue: () => '3' },
      async deferUpdate() {},
      async editReply(p) {
        badCdReplies.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(badCdReplies[0]), /Cooldown invalide/);

    const goodCdReplies = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => true,
      isChatInputCommand: () => false,
      isFromMessage: () => true,
      customId: 'suggestions:modal:cooldown',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      fields: { getTextInputValue: () => '90' },
      async deferUpdate() {},
      async editReply(p) {
        goodCdReplies.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(goodCdReplies[0]), /90s/);
    assert.equal(auditSuggestions.getGuildConfig(gid).cooldownSec, 90);

    // 6. Toggle OFF then ON
    const offUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:btn:toggle',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        offUpdates.push(p);
      },
    });
    assert.equal(auditSuggestions.getGuildConfig(gid).enabled, false);

    const onUpdates = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:btn:toggle',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        onUpdates.push(p);
      },
    });
    assert.equal(auditSuggestions.getGuildConfig(gid).enabled, true);

    // 7. Reset confirm
    const resetPrompt = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:btn:reset',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        resetPrompt.push(p);
      },
    });
    assert.deepEqual(
      uiV2.extractV2Buttons(resetPrompt[0]).map((b) => b.custom_id),
      ['suggestions:btn:reset_confirm', 'suggestions:btn:reset_cancel']
    );

    const resetDone = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:btn:reset_confirm',
      guild,
      channel: chan,
      user: { id: 'admin-1' },
      member: adminMember,
      client,
      async update(p) {
        resetDone.push(p);
      },
    });
    assert.match(uiV2.extractV2Text(resetDone[0]), /Configuration réinitialisée/);
    assert.equal(auditSuggestions.getGuildConfig(gid).channelId, null);
  });

  it('refuse les clics composants sans ManageGuild', async () => {
    const guild = createMockGuild({ id: 'sp-perm-1' });
    const chan = createMockChannel({ id: 'c-1', name: 'general' });
    const nonAdmin = createMockMember([PermissionFlagsBits.SendMessages]);
    const replies = [];
    await handleInteraction({
      isButton: () => true,
      isModalSubmit: () => false,
      isChatInputCommand: () => false,
      customId: 'suggestions:btn:refresh',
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
