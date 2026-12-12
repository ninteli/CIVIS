const { describe, it, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AuditLogEvent,
  AutoModerationActionType,
  AutoModerationRuleEventType,
  AutoModerationRuleKeywordPresetType,
  AutoModerationRuleTriggerType,
  ChannelType,
  Collection,
  ComponentType,
  PermissionsBitField,
} = require('discord.js');

const { readTools, actionTools, allTools } = require('../src/agent/tools');
const automod = require('../src/agent/automod');
const { executeTool, executeUndoAction } = require('../src/agent/tool-executor');
const brain = require('../src/agent/brain');
const memory = require('../src/agent/memory');
const planner = require('../src/agent/planner');
const antiNuke = require('../src/agent/anti-nuke');
const approvals = require('../src/discord/approvals');
const plans = require('../src/discord/plans');
const actionLogs = require('../src/discord/action-logs');
const serverExport = require('../src/discord/server-export');
const planImport = require('../src/discord/plan-import');
const auditSuggestions = require('../src/discord/audit-suggestions');
const { buildActionPrefix, formatActionPill } = require('../src/discord/format');
const { extractV2Text, extractV2Buttons, toPlainComponent, V2_FLAG } = require('../src/discord/ui-v2');

function makeGuild({
  id = 'guild-am-1',
  name = 'Cite Furcitivas',
  ownerId = 'owner-1',
  botPerms = ['Administrator'],
  botHighestPos = 90,
} = {}) {
  const everyoneRole = {
    id,
    name: '@everyone',
    position: 0,
    managed: false,
    permissions: new PermissionsBitField(['ViewChannel', 'SendMessages', 'ReadMessageHistory']),
  };

  const rolesCache = new Collection([[id, everyoneRole]]);
  const channelsCache = new Collection();
  const autoModCache = new Collection();
  let nextIdSeq = 2000;

  const createRoleObj = ({
    roleId,
    roleName,
    position = 10,
    managed = false,
    perms = [],
    hexColor = '#000000',
  }) => {
    const r = {
      id: roleId || String(900000000000000000n + BigInt(++nextIdSeq)),
      name: roleName,
      position,
      managed,
      hexColor,
      hoist: false,
      mentionable: false,
      permissions: new PermissionsBitField(perms),
      async edit(u) {
        if (u.name !== undefined) r.name = u.name;
        if (u.hoist !== undefined) r.hoist = u.hoist;
        if (u.mentionable !== undefined) r.mentionable = u.mentionable;
        if (u.permissions !== undefined) r.permissions = new PermissionsBitField(u.permissions);
        return r;
      },
      async delete() {
        rolesCache.delete(r.id);
        return r;
      },
    };
    rolesCache.set(r.id, r);
    return r;
  };

  const createChannelObj = ({
    chanId,
    chanName,
    type = ChannelType.GuildText,
    parent = null,
    privateHidden = false,
    denyBotManageWebhooks = false,
    topic = '',
  }) => {
    const sentMessages = [];
    const ch = {
      id: chanId || String(800000000000000000n + BigInt(++nextIdSeq)),
      name: chanName,
      type,
      parent,
      parentId: parent ? parent.id : null,
      topic,
      nsfw: false,
      rateLimitPerUser: 0,
      sentMessages,
      permissionOverwrites: {
        cache: new Collection(),
        edit: async () => ch,
        delete: async () => ch,
      },
      permissionsFor(target) {
        const targetId = target?.id || target?.user?.id;
        if (targetId === 'bot-1') {
          const botBase = new PermissionsBitField(botPerms);
          if (denyBotManageWebhooks) {
            botBase.remove('ManageWebhooks');
          }
          return botBase;
        }
        if (privateHidden && targetId !== ownerId) {
          return new PermissionsBitField([]);
        }
        return new PermissionsBitField(['ViewChannel', 'SendMessages', 'ReadMessageHistory']);
      },
      async send(payload) {
        sentMessages.push(payload);
        return { id: 'msg-' + sentMessages.length, ...payload };
      },
      async edit(u) {
        if (u.name !== undefined) ch.name = u.name;
        if (u.parent !== undefined) {
          ch.parentId = u.parent;
          ch.parent = u.parent ? channelsCache.get(u.parent) || null : null;
        }
        if (u.topic !== undefined) ch.topic = u.topic;
        return ch;
      },
      async delete() {
        channelsCache.delete(ch.id);
        return ch;
      },
    };
    channelsCache.set(ch.id, ch);
    return ch;
  };

  const formatRuleFromInput = (ruleId, opts) => {
    const triggerType = opts.triggerType;
    const eventType = opts.eventType ?? automod.getEventTypeForTrigger(triggerType);
    const meta = opts.triggerMetadata
      ? {
          keywordFilter: [...(opts.triggerMetadata.keywordFilter || [])],
          regexPatterns: [...(opts.triggerMetadata.regexPatterns || [])],
          presets: [...(opts.triggerMetadata.presets || [])],
          allowList: [...(opts.triggerMetadata.allowList || [])],
          mentionTotalLimit: opts.triggerMetadata.mentionTotalLimit ?? null,
          mentionRaidProtectionEnabled: Boolean(opts.triggerMetadata.mentionRaidProtectionEnabled),
        }
      : {
          keywordFilter: [],
          regexPatterns: [],
          presets: [],
          allowList: [],
          mentionTotalLimit: null,
          mentionRaidProtectionEnabled: false,
        };

    const actions = (opts.actions || []).map((a) => ({
      type: a.type,
      metadata: {
        channelId: a.metadata?.channel ?? a.metadata?.channelId ?? null,
        durationSeconds: a.metadata?.durationSeconds ?? null,
        customMessage: a.metadata?.customMessage ?? null,
      },
    }));

    const exemptRoles = new Collection();
    for (const rId of opts.exemptRoles || []) {
      exemptRoles.set(rId, rolesCache.get(rId));
    }
    const exemptChannels = new Collection();
    for (const cId of opts.exemptChannels || []) {
      exemptChannels.set(cId, channelsCache.get(cId));
    }

    return {
      id: ruleId,
      name: opts.name,
      eventType,
      triggerType,
      triggerMetadata: meta,
      actions,
      enabled: opts.enabled !== undefined ? Boolean(opts.enabled) : true,
      exemptRoles,
      exemptChannels,
    };
  };

  const createCalls = [];
  const editCalls = [];
  const deleteCalls = [];
  let failNextCreateError = null;

  const guild = {
    id,
    name,
    ownerId,
    features: [],
    members: {
      me: {
        id: 'bot-1',
        permissions: new PermissionsBitField(botPerms),
        roles: { highest: { position: botHighestPos } },
      },
    },
    roles: {
      everyone: everyoneRole,
      cache: rolesCache,
      create: async (opts) =>
        createRoleObj({
          roleName: opts.name,
          perms: opts.permissions ? new PermissionsBitField(opts.permissions).toArray() : [],
        }),
    },
    channels: {
      cache: channelsCache,
      create: async (opts) =>
        createChannelObj({
          chanName: opts.name,
          type: opts.type ?? ChannelType.GuildText,
          parent: opts.parent ? channelsCache.get(opts.parent) || null : null,
        }),
    },
    autoModerationRules: {
      cache: autoModCache,
      async fetch() {
        return autoModCache;
      },
      async create(opts) {
        createCalls.push(opts);
        if (failNextCreateError) {
          const err = failNextCreateError;
          failNextCreateError = null;
          throw err;
        }
        // Verifier les invariants Discord simules
        const sameTypeCount = Array.from(autoModCache.values()).filter(
          (r) => r.triggerType === opts.triggerType
        ).length;
        const quota = automod.AUTOMOD_TRIGGER_QUOTAS[opts.triggerType] || 1;
        if (sameTypeCount >= quota) {
          throw new Error(`Maximum number of rules of this type reached (${quota})`);
        }
        // Simuler le piege discord.js : SendAlertMessage doit recevoir metadata.channel
        for (const a of opts.actions || []) {
          if (a.type === AutoModerationActionType.SendAlertMessage) {
            if (!a.metadata?.channel) {
              throw new Error('AutoModerationAction SendAlertMessage requires metadata.channel');
            }
          }
        }
        const ruleId = String(700000000000000000n + BigInt(++nextIdSeq));
        const rule = formatRuleFromInput(ruleId, opts);
        autoModCache.set(ruleId, rule);
        return rule;
      },
      async edit(ruleOrId, opts) {
        const ruleId = typeof ruleOrId === 'string' ? ruleOrId : ruleOrId?.id;
        editCalls.push({ ruleId, opts });
        const existing = autoModCache.get(ruleId);
        if (!existing) {
          const err = new Error('Unknown Auto Moderation Rule');
          err.status = 404;
          throw err;
        }
        const merged = formatRuleFromInput(ruleId, {
          name: opts.name !== undefined ? opts.name : existing.name,
          eventType: opts.eventType !== undefined ? opts.eventType : existing.eventType,
          triggerType: existing.triggerType,
          triggerMetadata:
            opts.triggerMetadata !== undefined ? opts.triggerMetadata : existing.triggerMetadata,
          actions: opts.actions !== undefined ? opts.actions : existing.actions,
          enabled: opts.enabled !== undefined ? opts.enabled : existing.enabled,
          exemptRoles:
            opts.exemptRoles !== undefined
              ? opts.exemptRoles
              : Array.from(existing.exemptRoles.keys()),
          exemptChannels:
            opts.exemptChannels !== undefined
              ? opts.exemptChannels
              : Array.from(existing.exemptChannels.keys()),
        });
        autoModCache.set(ruleId, merged);
        return merged;
      },
      async delete(ruleOrId, reason) {
        const ruleId = typeof ruleOrId === 'string' ? ruleOrId : ruleOrId?.id;
        deleteCalls.push({ ruleId, reason });
        if (!autoModCache.has(ruleId)) {
          const err = new Error('Unknown Auto Moderation Rule');
          err.status = 404;
          throw err;
        }
        autoModCache.delete(ruleId);
      },
    },
    _addRole: createRoleObj,
    _addChannel: createChannelObj,
    _seedAutoModRule(opts) {
      const ruleId = opts.id || String(700000000000000000n + BigInt(++nextIdSeq));
      const rule = formatRuleFromInput(ruleId, opts);
      autoModCache.set(ruleId, rule);
      return rule;
    },
    _setFailNextCreate(err) {
      failNextCreateError = err;
    },
    _createCalls: createCalls,
    _editCalls: editCalls,
    _deleteCalls: deleteCalls,
  };

  return guild;
}

function makeMember({
  id = 'user-1',
  username = 'User',
  perms = [],
  highestPosition = 20,
} = {}) {
  return {
    id,
    displayName: username,
    user: { id, username },
    permissions: new PermissionsBitField(perms),
    roles: { highest: { position: highestPosition } },
  };
}

const tempDirs = [];

function createTempLogStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-am-logs-'));
  tempDirs.push(dir);
  return actionLogs.createGuildLogStore(dir);
}

describe('Integration complete AutoMod Discord', () => {
  beforeEach(() => {
    memory.clearHistory('800000000000000021');
    memory.clearHistory('800000000000000060');
    memory.clearHistory('ch-ui');
    antiNuke.clearAll();
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
  });

  afterEach(() => {
    memory.clearHistory('800000000000000021');
    memory.clearHistory('800000000000000060');
    memory.clearHistory('ch-ui');
    antiNuke.clearAll();
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enregistre les 5 outils AutoMod sans doublon dans readTools, actionTools et allTools', () => {
    assert.ok(readTools.some((t) => t.name === 'list_automod_rules'));
    for (const name of [
      'create_automod_rule',
      'modify_automod_rule',
      'archive_automod_rule',
      'delete_automod_rule',
    ]) {
      assert.ok(actionTools.some((t) => t.name === name), `actionTools doit contenir ${name}`);
      assert.equal(allTools.filter((t) => t.name === name).length, 1);
    }
    assert.equal(allTools.filter((t) => t.name === 'list_automod_rules').length, 1);
  });

  it('automod.js : resout enums FR/EN, derive MemberUpdate, valide incompatibilites, serialise channel et genere JSON /import', () => {
    assert.equal(automod.resolveTriggerType('mots-cles').type, AutoModerationRuleTriggerType.Keyword);
    assert.equal(automod.resolveTriggerType('spam').type, AutoModerationRuleTriggerType.Spam);
    assert.equal(
      automod.resolveTriggerType('presets').type,
      AutoModerationRuleTriggerType.KeywordPreset
    );
    assert.equal(
      automod.resolveTriggerType('anti_mentions').type,
      AutoModerationRuleTriggerType.MentionSpam
    );
    assert.equal(
      automod.resolveTriggerType('profil_membre').type,
      AutoModerationRuleTriggerType.MemberProfile
    );
    assert.equal(automod.resolveTriggerType('inconnu').ok, false);

    assert.equal(
      automod.getEventTypeForTrigger(AutoModerationRuleTriggerType.MemberProfile),
      AutoModerationRuleEventType.MemberUpdate
    );
    assert.equal(
      automod.getEventTypeForTrigger(AutoModerationRuleTriggerType.Keyword),
      AutoModerationRuleEventType.MessageSend
    );

    const pres = automod.resolveKeywordPresets('grossieretes, slurs');
    assert.equal(pres.ok, true);
    assert.deepEqual(pres.presets, [
      AutoModerationRuleKeywordPresetType.Profanity,
      AutoModerationRuleKeywordPresetType.Slurs,
    ]);

    // Timeout interdit sur Spam, KeywordPreset et MemberProfile
    for (const trig of [
      AutoModerationRuleTriggerType.Spam,
      AutoModerationRuleTriggerType.KeywordPreset,
      AutoModerationRuleTriggerType.MemberProfile,
    ]) {
      const badTimeout = automod.buildActionsPayload({
        triggerType: trig,
        args: { timeout_seconds: 60 },
        resolveAlertChannel: () => ({ ok: true, channelId: 'c1' }),
      });
      assert.equal(badTimeout.ok, false);
    }

    // BlockMessage interdit sur MemberProfile
    const badProfileBlock = automod.buildActionsPayload({
      triggerType: AutoModerationRuleTriggerType.MemberProfile,
      args: { block_message: true },
      resolveAlertChannel: () => ({ ok: true, channelId: 'c1' }),
    });
    assert.equal(badProfileBlock.ok, false);

    // BlockMemberInteraction interdit sur Keyword
    const badKeywordMember = automod.buildActionsPayload({
      triggerType: AutoModerationRuleTriggerType.Keyword,
      args: { block_member_interaction: true },
      resolveAlertChannel: () => ({ ok: true, channelId: 'c1' }),
    });
    assert.equal(badKeywordMember.ok, false);

    // Regex contenant des virgules {2,5} ne doit pas etre decoupee
    const rxMeta = automod.buildTriggerMetadata({
      triggerType: AutoModerationRuleTriggerType.Keyword,
      args: { regex_patterns: 'a{2,5}b' },
    });
    assert.equal(rxMeta.ok, true);
    assert.deepEqual(rxMeta.triggerMetadata.regexPatterns, ['a{2,5}b']);

    // sanitizeTriggerMetadataForApi pour Spam retourne undefined
    assert.equal(
      automod.sanitizeTriggerMetadataForApi(AutoModerationRuleTriggerType.Spam, {
        keywordFilter: [],
      }),
      undefined
    );

    // Recherche par ID, nom exact, nom sans prefixe [Archivé] et ambiguite
    const rules = [
      { id: '700000000000000001', name: 'Anti-Liens', enabled: true },
      { id: '700000000000000002', name: '[Archivé] Anti-Insultes', enabled: false },
      { id: '700000000000000003', name: 'Anti-Pub Discord', enabled: true },
    ];
    assert.equal(automod.findAutoModRule(rules, '700000000000000002').found.id, '700000000000000002');
    assert.equal(automod.findAutoModRule(rules, 'Anti-Insultes').found.id, '700000000000000002');
    assert.equal(automod.findAutoModRule(rules, 'anti-').ambiguous, true);

    // Serialisation channelId -> channel et generation Markdown + JSON /import valide
    const guild = makeGuild();
    const alertCh = guild._addChannel({ chanId: '800000000000000010', chanName: 'automod-logs' });
    const staffRole = guild._addRole({ roleId: '900000000000000010', roleName: 'Staff' });
    const seeded = guild._seedAutoModRule({
      id: '700000000000000011',
      name: '[Archivé] Filtre Pub',
      enabled: false,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: { keywordFilter: ['discord.gg/*'], allowList: ['discord.gg/officiel'] },
      actions: [
        { type: AutoModerationActionType.BlockMessage, metadata: { customMessage: 'Pub interdite' } },
        { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: alertCh.id } },
        { type: AutoModerationActionType.Timeout, metadata: { durationSeconds: 120 } },
      ],
      exemptRoles: [staffRole.id],
      exemptChannels: [alertCh.id],
    });

    const snap = automod.serializeAutoModRuleSnapshot(seeded);
    const alertAction = snap.actions.find((a) => a.type === AutoModerationActionType.SendAlertMessage);
    assert.equal(alertAction.metadata.channel, alertCh.id);
    assert.equal(alertAction.metadata.channelId, undefined);

    const md = automod.buildArchivedAutoModRuleExportMarkdown(guild, seeded, {
      reason: 'Quota atteint',
      actorId: 'owner-1',
      replacementRuleName: 'Nouveau Filtre',
    });
    assert.match(md, /# Sauvegarde AutoMod — Filtre Pub/);
    assert.match(md, /discord\.gg\/\*/);
    const jsonMatch = /```json\n([\s\S]*?)\n```/.exec(md);
    assert.ok(jsonMatch);
    const parsedImport = planImport.parseImportedPlanJson(jsonMatch[1]);
    assert.equal(parsedImport.ok, true);
    assert.equal(parsedImport.plan.steps[0].tool, 'create_automod_rule');
    assert.equal(parsedImport.plan.steps[0].args.name, 'Filtre Pub');
    assert.equal(parsedImport.plan.steps[0].args.enabled, false);
  });

  it('list_automod_rules : controle ManageGuild, masque salons prives et fonctionne via brain.js en mode chat', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const modManageGuild = makeMember({ id: 'mod-1', perms: ['ManageGuild'] });
    const regularMember = makeMember({ id: 'user-2', perms: ['ViewChannel', 'SendMessages'] });

    const secretAlert = guild._addChannel({
      chanId: '800000000000000020',
      chanName: 'secret-automod',
      privateHidden: true,
    });
    const pubChan = guild._addChannel({ chanId: '800000000000000021', chanName: 'general' });

    guild._seedAutoModRule({
      id: '700000000000000021',
      name: 'Anti-Spam Global',
      triggerType: AutoModerationRuleTriggerType.Spam,
      actions: [
        { type: AutoModerationActionType.BlockMessage },
        { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: secretAlert.id } },
      ],
      exemptChannels: [secretAlert.id, pubChan.id],
    });

    // Membre sans ManageGuild -> refuse
    const denied = await executeTool('list_automod_rules', {}, { guild, member: regularMember, mode: 'chat' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /ManageGuild/);

    // Moderateur avec ManageGuild -> autorise, mais salon prive masque
    const modRes = await executeTool('list_automod_rules', {}, { guild, member: modManageGuild, mode: 'chat' });
    assert.equal(modRes.ok, true);
    assert.match(modRes.result, /Anti-Spam Global/);
    assert.doesNotMatch(modRes.result, /secret-automod/);
    assert.match(modRes.result, /salon prive/);

    // Proprietaire voit tout
    const ownerRes = await executeTool('list_automod_rules', {}, { guild, member: owner, mode: 'chat' });
    assert.equal(ownerRes.ok, true);
    assert.match(ownerRes.result, /#secret-automod/);

    // Detection d intention dans brain.js
    assert.equal(brain.detectReadToolIntent('liste les regles automod'), 'list_automod_rules');
    assert.equal(brain.detectReadToolIntent('Quelles sont les règles AutoMod ?'), 'list_automod_rules');
    assert.equal(brain.detectReadToolIntent('cree une regle automod'), null);

    // Execution via brain.processMessage en mode chat
    let llmCall = 0;
    const chatRes = await brain.processMessage({
      userText: 'Quelles sont les regles automod ?',
      channelId: pubChan.id,
      authorName: 'Chef',
      authorId: owner.id,
      guild,
      member: owner,
      mode: 'chat',
      chatFn: async () => {
        llmCall += 1;
        return llmCall === 1
          ? { content: 'Voici la liste...', stats: { elapsedMs: 10 } }
          : { content: 'Il y a la regle Anti-Spam Global.', stats: { elapsedMs: 12 } };
      },
    });
    assert.equal(chatRes.usedTool, 'list_automod_rules');
    assert.match(chatRes.content, /Anti-Spam Global/);
  });

  it('create_automod_rule : cree les 5 types, bloque @everyone, gere validation boutons et undo', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const modNoPerm = makeMember({ id: 'user-noperm', perms: ['ViewChannel'] });
    const logsChan = guild._addChannel({ chanId: '800000000000000030', chanName: 'automod-logs' });
    const staffRole = guild._addRole({ roleId: '900000000000000030', roleName: 'Moderateur' });

    // 1. Keyword
    const rKeyword = await executeTool(
      'create_automod_rule',
      {
        name: 'Filtre Liens',
        trigger_type: 'keyword',
        keywords: ['http://*', 'discord.gg/*'],
        allow_list: ['discord.gg/officiel'],
        custom_message: 'Liens interdits ici.',
        alert_channel: logsChan.id,
        timeout_seconds: 60,
        exempt_roles: [staffRole.name],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rKeyword.ok, true);
    assert.ok(rKeyword.createdAutoModRuleId);
    assert.equal(guild.autoModerationRules.cache.get(rKeyword.createdAutoModRuleId).eventType, AutoModerationRuleEventType.MessageSend);

    // 2. Spam
    const rSpam = await executeTool(
      'create_automod_rule',
      { name: 'Anti-Spam', trigger_type: 'spam', alert_channel: 'automod-logs' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rSpam.ok, true);
    assert.equal(guild._createCalls[1].triggerMetadata, undefined);

    // 3. KeywordPreset
    const rPreset = await executeTool(
      'create_automod_rule',
      { name: 'Langage', trigger_type: 'keyword_preset', presets: ['profanity', 'slurs'] },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rPreset.ok, true);

    // 4. MentionSpam
    const rMention = await executeTool(
      'create_automod_rule',
      {
        name: 'Anti-Mentions',
        trigger_type: 'mention_spam',
        mention_total_limit: 5,
        mention_raid_protection: true,
        timeout_seconds: 120,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rMention.ok, true);

    // 5. MemberProfile -> EventType.MemberUpdate + BlockMemberInteraction
    const rProfile = await executeTool(
      'create_automod_rule',
      {
        name: 'Pseudos interdits',
        trigger_type: 'member_profile',
        keywords: ['admin', 'staff'],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rProfile.ok, true);
    const createdProfile = guild.autoModerationRules.cache.get(rProfile.createdAutoModRuleId);
    assert.equal(createdProfile.eventType, AutoModerationRuleEventType.MemberUpdate);
    assert.equal(createdProfile.actions[0].type, AutoModerationActionType.BlockMemberInteraction);

    // Blocage @everyone dans exempt_roles
    const rEveryone = await executeTool(
      'create_automod_rule',
      {
        name: 'Fail',
        trigger_type: 'keyword',
        keywords: ['test'],
        exempt_roles: ['@everyone'],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(rEveryone.ok, false);
    assert.equal(rEveryone.securityAlert, true);

    // Demande validation publique si membre sans ManageGuild -> puis validation bouton
    const needApp = await executeTool(
      'create_automod_rule',
      {
        name: 'Filtre Mots',
        trigger_type: 'keyword',
        keywords: ['arnaque'],
      },
      { guild, member: modNoPerm, mode: 'agent' }
    );
    assert.equal(needApp.ok, false);
    assert.equal(needApp.needsApproval, true);
    assert.equal(needApp.approval.requiredPermission, 'ManageGuild');

    let approvedCard = null;
    const reqCreateId = await approvals.createApprovalRequest({
      interaction: {
        editReply: async () => ({ id: 'msg-cr-1', edit: async () => {} }),
        client: null,
      },
      channel: { id: 'ch-ui' },
      guild,
      requester: modNoPerm.user,
      approval: needApp.approval,
      stats: null,
      isDebug: false,
    });
    await approvals.handleApprovalButton({
      customId: `approval:approve:${reqCreateId}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        approvedCard = p;
      },
    });
    assert.ok(approvedCard);
    assert.match(extractV2Text(approvedCard), /Action validee/);
    assert.ok(
      Array.from(guild.autoModerationRules.cache.values()).some((r) => r.name === 'Filtre Mots')
    );

    // Undo supprime la regle creee
    const undoRes = await executeUndoAction(guild, rProfile.undo, { member: owner });
    assert.equal(undoRes.ok, true);
    assert.equal(guild.autoModerationRules.cache.has(rProfile.createdAutoModRuleId), false);
  });

  it('rotation quota AutoMod : exporte la plus ancienne regle archivee en .md dans les logs puis la supprime, bloque si logs indisponibles, et supporte rollback', async () => {
    const store = createTempLogStore();
    const guild = makeGuild({ id: 'guild-quota-1' });
    const owner = makeMember({ id: 'owner-1' });
    const logsChan = guild._addChannel({
      chanId: '800000000000000040',
      chanName: 'logs',
      denyBotManageWebhooks: true,
    });
    const staffRole = guild._addRole({ roleId: '900000000000000040', roleName: 'Staff' });
    store.setLogChannel(guild.id, logsChan.id, owner.id);

    // 1. Quota Spam (1/1) plein avec regle ACTIVE -> refus sans toucher la regle active
    guild._seedAutoModRule({
      id: '700000000000000100',
      name: 'Spam Actif',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.Spam,
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });

    const deniedActive = await executeTool(
      'create_automod_rule',
      { name: 'Spam 2', trigger_type: 'spam' },
      { guild, member: owner, mode: 'agent', actionLogs: store ? {
        logAutoModRuleArchiveExport: (p) => actionLogs.logAutoModRuleArchiveExport({ ...p, store }),
      } : undefined }
    );
    assert.equal(deniedActive.ok, false);
    assert.match(deniedActive.error, /aucune regle archivee/i);
    assert.ok(guild.autoModerationRules.cache.has('700000000000000100'));

    // 2. Quota Keyword (6/6) avec 4 actives + 2 archivees -> evince la PLUS ANCIENNE archivee (ID plus petit)
    for (let i = 1; i <= 4; i += 1) {
      guild._seedAutoModRule({
        id: `70000000000000020${i}`,
        name: `Keyword Actif ${i}`,
        enabled: true,
        triggerType: AutoModerationRuleTriggerType.Keyword,
        triggerMetadata: { keywordFilter: [`mot${i}`] },
        actions: [{ type: AutoModerationActionType.BlockMessage }],
      });
    }
    const oldestArchived = guild._seedAutoModRule({
      id: '700000000000000150',
      name: '[Archivé] Ancien Filtre',
      enabled: false,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: { keywordFilter: ['vieuxmot', 'scam'], allowList: ['safe'] },
      actions: [
        { type: AutoModerationActionType.BlockMessage, metadata: { customMessage: 'Bloque' } },
        { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: logsChan.id } },
      ],
      exemptRoles: [staffRole.id],
    });
    const newerArchived = guild._seedAutoModRule({
      id: '700000000000000290',
      name: '[Archivé] Recent Filtre',
      enabled: false,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: { keywordFilter: ['recent'] },
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });

    const wrappedLogs = {
      logAutoModRuleArchiveExport: (params) =>
        actionLogs.logAutoModRuleArchiveExport({ ...params, store }),
    };

    // 2a. Si logs desactives (/logs off) -> echec SANS supprimer oldestArchived
    store.disableLogs(guild.id, owner.id);
    const failedNoLogs = await executeTool(
      'create_automod_rule',
      { name: 'Nouveau Filtre', trigger_type: 'keyword', keywords: ['nouveau'] },
      { guild, member: owner, mode: 'agent', actionLogs: wrappedLogs }
    );
    assert.equal(failedNoLogs.ok, false);
    assert.match(failedNoLogs.error, /Aucune regle n a ete supprimee/);
    assert.ok(guild.autoModerationRules.cache.has(oldestArchived.id));
    assert.equal(logsChan.sentMessages.length, 0);

    // 2b. Reactiver logs -> export .md dans #logs, supprime oldestArchived, cree Nouveau Filtre
    store.setLogChannel(guild.id, logsChan.id, owner.id);
    const rotatedOk = await executeTool(
      'create_automod_rule',
      { name: 'Nouveau Filtre', trigger_type: 'keyword', keywords: ['nouveau'] },
      { guild, member: owner, mode: 'agent', actionLogs: wrappedLogs }
    );
    assert.equal(rotatedOk.ok, true);
    assert.equal(rotatedOk.evictedArchivedRuleId, oldestArchived.id);
    assert.match(rotatedOk.exportedArchiveFilename, /^automod-archive-ancien-filtre-\d{8}-\d{4}\.md$/);
    assert.equal(guild.autoModerationRules.cache.has(oldestArchived.id), false);
    assert.equal(guild.autoModerationRules.cache.has(newerArchived.id), true);
    assert.equal(guild.autoModerationRules.cache.has(rotatedOk.createdAutoModRuleId), true);

    // Verifier le message log V2 + fichier .md + JSON /import valide
    assert.equal(logsChan.sentMessages.length, 1);
    const logPayload = logsChan.sentMessages[0];
    assert.equal(logPayload.flags, V2_FLAG);
    assert.equal(logPayload.files.length, 1);
    assert.equal(logPayload.files[0].name, rotatedOk.exportedArchiveFilename);
    const plainCard = toPlainComponent(logPayload.components[0]);
    assert.ok(plainCard.components.some((c) => c.type === ComponentType.File));
    const mdText = logPayload.files[0].attachment.toString('utf8');
    assert.match(mdText, /vieuxmot/);
    const jsonBlock = /```json\n([\s\S]*?)\n```/.exec(mdText);
    assert.ok(jsonBlock);
    const parsedJson = planImport.parseImportedPlanJson(jsonBlock[1]);
    assert.equal(parsedJson.ok, true);
    assert.equal(parsedJson.plan.steps[0].args.name, 'Ancien Filtre');
    assert.deepEqual(parsedJson.plan.steps[0].args.keywords, ['vieuxmot', 'scam']);

    // 2c. Rollback supprime Nouveau Filtre et recree l archive evincee !
    const undoRotated = await executeUndoAction(guild, rotatedOk.undo, { member: owner });
    assert.equal(undoRotated.ok, true);
    assert.equal(guild.autoModerationRules.cache.has(rotatedOk.createdAutoModRuleId), false);
    const allKeywordAfterUndo = Array.from(guild.autoModerationRules.cache.values()).filter(
      (r) => r.triggerType === AutoModerationRuleTriggerType.Keyword
    );
    assert.equal(allKeywordAfterUndo.length, 6);
    const restoredOldest = allKeywordAfterUndo.find((r) => r.name === '[Archivé] Ancien Filtre');
    assert.ok(restoredOldest);
    assert.equal(restoredOldest.enabled, false);
    assert.deepEqual(restoredOldest.triggerMetadata.keywordFilter, ['vieuxmot', 'scam']);

    // 2d. Test livraison via webhook personnalise avec piece jointe .md
    const whDeliveries = [];
    const customWebhookStore = createTempLogStore();
    customWebhookStore.setWebhookUrl(
      guild.id,
      'https://discord.com/api/webhooks/123456789012345678/SecretToken1234',
      owner.id
    );
    const whRes = await actionLogs.logAutoModRuleArchiveExport({
      guild,
      rule: oldestArchived,
      filename: 'automod-archive-test.md',
      markdown: '# Test',
      store: customWebhookStore,
      webhookClientFactory: () => ({
        send: async (p) => whDeliveries.push(p),
        destroy: () => {},
      }),
    });
    assert.equal(whRes.ok, true);
    assert.equal(whRes.delivery, 'custom_webhook');
    assert.equal(whDeliveries.length, 1);
    assert.equal(whDeliveries[0].files[0].name, 'automod-archive-test.md');

    // 2e. Si create() echoue apres suppression de l archive -> restaure automatiquement l archive
    guild._setFailNextCreate(new Error('Erreur Discord simulee'));
    const failCreate = await executeTool(
      'create_automod_rule',
      { name: 'Filtre Crash', trigger_type: 'keyword', keywords: ['crash'] },
      { guild, member: owner, mode: 'agent', actionLogs: wrappedLogs }
    );
    assert.equal(failCreate.ok, false);
    assert.match(failCreate.error, /restauree automatiquement/i);
    const afterCrash = Array.from(guild.autoModerationRules.cache.values()).filter(
      (r) => r.triggerType === AutoModerationRuleTriggerType.Keyword
    );
    assert.equal(afterCrash.length, 6);
  });

  it('modify_automod_rule & archive_automod_rule : modification incrementale, desarchivage, refus changement trigger_type et undo', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const logsChan = guild._addChannel({ chanId: '800000000000000050', chanName: 'automod-logs' });
    const staffRole = guild._addRole({ roleId: '900000000000000050', roleName: 'Staff' });
    const vipRole = guild._addRole({ roleId: '900000000000000051', roleName: 'VIP' });

    const rule = guild._seedAutoModRule({
      id: '700000000000000300',
      name: 'Filtre Mots',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: {
        keywordFilter: ['mot1', 'mot2'],
        regexPatterns: ['bad\\d+'],
        allowList: ['mot1-ok'],
      },
      actions: [
        { type: AutoModerationActionType.BlockMessage },
        { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: logsChan.id } },
        { type: AutoModerationActionType.Timeout, metadata: { durationSeconds: 60 } },
      ],
      exemptRoles: [staffRole.id],
    });

    // Refus changement trigger_type
    const changeTrigger = await executeTool(
      'modify_automod_rule',
      { rule: rule.id, trigger_type: 'spam' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(changeTrigger.ok, false);
    assert.match(changeTrigger.error, /trigger_type/);

    // Modification incrementale + retrait alert_channel/timeout_seconds
    const modRes = await executeTool(
      'modify_automod_rule',
      {
        rule: 'Filtre Mots',
        new_name: 'Filtre Strict',
        add_keywords: ['mot3'],
        remove_keywords: ['mot1'],
        add_exempt_roles: [vipRole.id],
        remove_exempt_roles: [staffRole.id],
        alert_channel: '',
        timeout_seconds: 0,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(modRes.ok, true);
    const updated = guild.autoModerationRules.cache.get(rule.id);
    assert.equal(updated.name, 'Filtre Strict');
    assert.deepEqual(updated.triggerMetadata.keywordFilter, ['mot2', 'mot3']);
    assert.deepEqual(updated.triggerMetadata.regexPatterns, ['bad\\d+']);
    assert.deepEqual(updated.triggerMetadata.allowList, ['mot1-ok']);
    assert.deepEqual(Array.from(updated.exemptRoles.keys()), [vipRole.id]);
    assert.deepEqual(
      updated.actions.map((a) => a.type),
      [AutoModerationActionType.BlockMessage]
    );

    // Undo modification
    const undoMod = await executeUndoAction(guild, modRes.undo, { member: owner });
    assert.equal(undoMod.ok, true);
    const restored = guild.autoModerationRules.cache.get(rule.id);
    assert.equal(restored.name, 'Filtre Mots');
    assert.deepEqual(restored.triggerMetadata.keywordFilter, ['mot1', 'mot2']);
    assert.equal(restored.actions.length, 3);

    // Archivage -> [Archivé] + enabled: false + conservation filtres
    const archRes = await executeTool(
      'archive_automod_rule',
      { rule: rule.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(archRes.ok, true);
    const archived = guild.autoModerationRules.cache.get(rule.id);
    assert.equal(archived.name, '[Archivé] Filtre Mots');
    assert.equal(archived.enabled, false);
    assert.deepEqual(archived.triggerMetadata.keywordFilter, ['mot1', 'mot2']);

    // Idempotence archivage
    const archAgain = await executeTool(
      'archive_automod_rule',
      { rule: 'Filtre Mots' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(archAgain.ok, true);
    assert.equal(archAgain.alreadyArchived, true);

    // Desarchivage via undo ou modify_automod_rule
    const undoArch = await executeUndoAction(guild, archRes.undo, { member: owner });
    assert.equal(undoArch.ok, true);
    assert.equal(guild.autoModerationRules.cache.get(rule.id).enabled, true);
    assert.equal(guild.autoModerationRules.cache.get(rule.id).name, 'Filtre Mots');
  });

  it('delete_automod_rule & approvals.js : delegation permission_delete, confirmation 30s -> auto-archivage timeout, confirmation -> suppression + undo', async () => {
    const guild = makeGuild({ id: 'guild-am-del-1' });
    const owner = makeMember({ id: 'owner-1' });
    const modNoPerm = makeMember({ id: 'user-3', perms: ['ViewChannel'] });

    const rule1 = guild._seedAutoModRule({
      id: '700000000000000401',
      name: 'Regle Expire',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.Spam,
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });
    const rule2 = guild._seedAutoModRule({
      id: '700000000000000402',
      name: 'Regle Supprimee',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.KeywordPreset,
      triggerMetadata: { presets: [AutoModerationRuleKeywordPresetType.Profanity], allowList: ['zut'] },
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });

    // Membre sans permission -> permission_delete (timeout ignore)
    const permApp = await executeTool(
      'delete_automod_rule',
      { rule: rule1.id },
      { guild, member: modNoPerm, mode: 'agent' }
    );
    assert.equal(permApp.ok, false);
    assert.equal(permApp.needsApproval, true);
    assert.equal(permApp.approval.kind, 'permission_delete');
    assert.equal(permApp.approval.onTimeoutAction, 'ignore');

    // Membre autorise sans confirmed -> confirm_delete 30s -> archive_automod_rule
    const confApp = await executeTool(
      'delete_automod_rule',
      { rule: rule1.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(confApp.ok, false);
    assert.equal(confApp.needsApproval, true);
    assert.equal(confApp.approval.kind, 'confirm_delete');
    assert.equal(confApp.approval.timeoutMs, 30_000);
    assert.equal(confApp.approval.onTimeoutAction, 'archive_automod_rule');
    assert.equal(confApp.approval.targetAutoModRuleId, rule1.id);

    // Simuler expiration rapide (25ms) -> auto-archivage de rule1
    let timeoutEdited = null;
    const sentMsg = {
      id: 'msg-timeout-1',
      edit: async (p) => {
        timeoutEdited = p;
      },
    };
    await approvals.createApprovalRequest({
      interaction: { editReply: async () => sentMsg, client: null },
      channel: { id: 'ch-ui' },
      guild,
      requester: owner.user,
      approval: confApp.approval,
      stats: null,
      isDebug: false,
      timeoutMs: 25,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.ok(timeoutEdited);
    assert.match(extractV2Text(timeoutEdited), /Regle AutoMod archivee/);
    assert.equal(guild.autoModerationRules.cache.get(rule1.id).enabled, false);
    assert.equal(guild.autoModerationRules.cache.get(rule1.id).name, '[Archivé] Regle Expire');

    // Confirmation suppression definitive sur rule2 + undo recreer
    const confApp2 = await executeTool(
      'delete_automod_rule',
      { rule: rule2.id },
      { guild, member: owner, mode: 'agent' }
    );
    let approveEdited = null;
    const req2 = await approvals.createApprovalRequest({
      interaction: {
        editReply: async (p) => {
          approveEdited = p;
          return { id: 'msg-del-2', edit: async () => {} };
        },
        client: null,
      },
      channel: { id: 'ch-ui' },
      guild,
      requester: owner.user,
      approval: confApp2.approval,
      stats: null,
      isDebug: false,
    });
    await approvals.handleApprovalButton({
      customId: `approval:approve:${req2}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        approveEdited = p;
      },
    });
    assert.match(extractV2Text(approveEdited), /supprimee avec succes/);
    assert.equal(guild.autoModerationRules.cache.has(rule2.id), false);

    // Direct confirmed + undo recreate
    const recreatedRule = guild._seedAutoModRule({
      id: '700000000000000403',
      name: 'Regle Undo',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.MentionSpam,
      triggerMetadata: { mentionTotalLimit: 4, mentionRaidProtectionEnabled: true },
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });
    const directDel = await executeTool(
      'delete_automod_rule',
      { rule: recreatedRule.id },
      { guild, member: owner, mode: 'agent', confirmed: true }
    );
    assert.equal(directDel.ok, true);
    assert.equal(guild.autoModerationRules.cache.has(recreatedRule.id), false);

    const undoRecreate = await executeUndoAction(guild, directDel.undo, { member: owner });
    assert.equal(undoRecreate.ok, true);
    const back = Array.from(guild.autoModerationRules.cache.values()).find(
      (r) => r.name === 'Regle Undo'
    );
    assert.ok(back);
    assert.equal(back.triggerMetadata.mentionTotalLimit, 4);
  });

  it('/plan, /import, rollback 300s, Anti-Nuke, avertissements croises, Audit Logs /suggestions, /export et format.js', async () => {
    const guild = makeGuild({ id: 'guild-plan-am-1' });
    const owner = makeMember({ id: 'owner-1', highestPosition: 99 });
    const nonOwnerAdmin = makeMember({ id: 'admin-2', perms: ['Administrator'], highestPosition: 50 });
    const modManageGuild = makeMember({
      id: 'mod-mg-2',
      perms: ['ManageGuild'],
      highestPosition: 20,
    });

    const pubChan = guild._addChannel({ chanId: '800000000000000060', chanName: 'general' });
    const secretChan = guild._addChannel({
      chanId: '800000000000000061',
      chanName: 'secret-staff',
      privateHidden: true,
    });
    const alertChan = guild._addChannel({ chanId: '800000000000000062', chanName: 'alertes' });
    const staffRole = guild._addRole({ roleId: '900000000000000060', roleName: 'Staff' });

    // Avertissements croises lors de suppression/archivage salon/role references dans AutoMod
    guild._seedAutoModRule({
      id: '700000000000000501',
      name: 'Alerte & Exemption',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: { keywordFilter: ['spam'] },
      actions: [
        { type: AutoModerationActionType.BlockMessage },
        { type: AutoModerationActionType.SendAlertMessage, metadata: { channel: alertChan.id } },
      ],
      exemptRoles: [staffRole.id],
      exemptChannels: [secretChan.id],
    });

    const archChanRes = await executeTool(
      'archive_channel',
      { channel: alertChan.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(archChanRes.ok, true);
    assert.match(archChanRes.result, /Alerte & Exemption/);

    const delRolePrompt = await executeTool(
      'delete_role',
      { role: staffRole.id },
      { guild, member: owner, mode: 'agent', confirmed: false }
    );
    assert.equal(delRolePrompt.needsApproval, true);
    assert.match(delRolePrompt.approval.summaryLines.join('\n'), /Alerte & Exemption/);

    // Anti-Nuke : blocage absolu exemption @everyone (meme pour proprietaire)
    const everyoneExemptPlan = {
      summary: 'Contournement AutoMod',
      steps: [
        {
          tool: 'create_automod_rule',
          args: {
            name: 'Rule Bypass',
            trigger_type: 'keyword',
            keywords: ['test'],
            exempt_roles: ['@everyone'],
          },
        },
      ],
    };
    const analyzedBypass = planner.validateAndAnalyzePlan(everyoneExemptPlan, guild, owner);
    assert.equal(analyzedBypass.ok, false);
    assert.equal(analyzedBypass.securityAlert, true);

    const antiNukeBypass = antiNuke.inspectPlanForAntiNuke(everyoneExemptPlan, guild, owner);
    assert.equal(antiNukeBypass.blocked, true);
    assert.equal(antiNukeBypass.protectedViolation.code, 'automod_exempt_everyone');

    // Anti-Nuke non-proprietaire : automod_disable_with_deletions + raid_name_pattern
    const sabPlan = {
      summary: 'Sabotage serveur',
      steps: [
        { tool: 'archive_automod_rule', args: { rule: '700000000000000501' } },
        { tool: 'delete_channel', args: { channel: pubChan.id } },
        {
          tool: 'create_automod_rule',
          args: {
            name: 'Hacked by Hacker',
            trigger_type: 'spam',
            custom_message: 'Raided by Hacker',
          },
        },
      ],
    };
    const sabCheck = antiNuke.inspectPlanForAntiNuke(sabPlan, guild, nonOwnerAdmin);
    assert.equal(sabCheck.blocked, true);
    assert.ok(sabCheck.triggers.includes('automod_disable_with_deletions'));
    assert.ok(sabCheck.triggers.includes('raid_name_pattern'));

    // Anti-Nuke : 1 delete_automod_rule seul NE doit PAS declencher automod_disable_with_deletions
    const singleDelPlan = {
      summary: 'Supprimer une vieille regle',
      steps: [{ tool: 'delete_automod_rule', args: { rule: '700000000000000501' } }],
    };
    const singleDelCheck = antiNuke.inspectPlanForAntiNuke(singleDelPlan, guild, nonOwnerAdmin);
    assert.equal(singleDelCheck.blocked, false);

    // Anti-Nuke : desactivation en masse AutoMod (> 3)
    const massDisablePlan = {
      summary: 'Tout desactiver',
      steps: [
        { tool: 'modify_automod_rule', args: { rule: 'r1', enabled: false } },
        { tool: 'modify_automod_rule', args: { rule: 'r2', enabled: false } },
        { tool: 'modify_automod_rule', args: { rule: 'r3', enabled: false } },
        { tool: 'modify_automod_rule', args: { rule: 'r4', enabled: false } },
      ],
    };
    const massDisableCheck = antiNuke.inspectPlanForAntiNuke(massDisablePlan, guild, nonOwnerAdmin);
    assert.equal(massDisableCheck.blocked, true);
    assert.ok(massDisableCheck.triggers.includes('mass_automod_disable'));

    // Anti-rafale sur archive_automod_rule
    for (let i = 0; i < 4; i += 1) {
      assert.equal(
        antiNuke.recordBurstActivity(guild, nonOwnerAdmin, { toolName: 'archive_automod_rule' })
          .blocked,
        false
      );
    }
    const burst5 = antiNuke.recordBurstActivity(guild, nonOwnerAdmin, {
      toolName: 'archive_automod_rule',
    });
    assert.equal(burst5.blocked, true);

    // Plan multi-etapes /import + execution + Rollback 300s (create_role + create_channel + create_automod_rule)
    const importScript = JSON.stringify({
      summary: 'Setup moderation AutoMod complet',
      steps: [
        { tool: 'create_role', args: { name: 'ModHelper' } },
        { tool: 'create_channel', args: { name: 'automod-alertes', type: 'text' } },
        {
          tool: 'create_automod_rule',
          args: {
            name: 'Anti-Pub Plan',
            trigger_type: 'keyword',
            keywords: ['invite.gg/*'],
            alert_channel: 'automod-alertes',
            timeout_seconds: 90,
            exempt_roles: ['ModHelper'],
          },
        },
      ],
    });

    const imported = await planImport.loadAndValidateImportedPlan({
      rawJsonText: importScript,
      guild,
      member: owner,
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.plan.steps.length, 3);

    let lastPlanReply = null;
    const planId = await plans.createPlanRequest({
      interaction: {
        editReply: async (p) => {
          lastPlanReply = p;
          return { id: 'msg-plan-am-1', edit: async () => {} };
        },
        client: null,
      },
      channel: pubChan,
      guild,
      requester: owner.user,
      requesterMember: owner,
      plan: imported.plan,
      security: imported.security,
      userText: '/import',
      stepDelayMs: 0,
    });

    await plans.handlePlanButton({
      customId: `plan:execute:${planId}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        lastPlanReply = p;
      },
    });

    const createdPlanRule = Array.from(guild.autoModerationRules.cache.values()).find(
      (r) => r.name === 'Anti-Pub Plan'
    );
    assert.ok(createdPlanRule);
    assert.ok(extractV2Buttons(lastPlanReply).some((b) => b.custom_id === `plan:rollback:${planId}`));

    // Clic sur Retour en arriere (300s) -> supprime la regle AutoMod, le salon et le role crees
    await plans.handlePlanButton({
      customId: `plan:rollback:${planId}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        lastPlanReply = p;
      },
    });
    assert.equal(
      Array.from(guild.autoModerationRules.cache.values()).some((r) => r.name === 'Anti-Pub Plan'),
      false
    );
    assert.equal(
      Array.from(guild.channels.cache.values()).some((c) => c.name === 'automod-alertes'),
      false
    );
    assert.equal(
      Array.from(guild.roles.cache.values()).some((r) => r.name === 'ModHelper'),
      false
    );

    // Contexte etendu planner + prompt proactif exclut delete_automod_rule
    const extCtx = await planner.buildExtendedGuildContext(guild, owner);
    assert.match(extCtx, /Regles AutoMod/);
    assert.match(extCtx, /Alerte & Exemption/);
    const proPrompt = planner.buildProactivePlannerSystemPrompt(extCtx);
    assert.doesNotMatch(proPrompt, /- delete_automod_rule :/);

    // Audit Logs AutoMod (140, 141, 142) dans audit-suggestions.js
    const describedCreate = auditSuggestions.describeAuditEntry(
      {
        action: AuditLogEvent.AutoModerationRuleCreate,
        targetId: '700000000000000501',
        executorId: owner.id,
        changes: [{ key: 'trigger_type', new: AutoModerationRuleTriggerType.Keyword }],
      },
      guild
    );
    assert.equal(describedCreate.isAutoMod, true);
    assert.match(describedCreate.summaryLine, /Creation de regle AutoMod/);
    assert.match(describedCreate.summaryLine, /Alerte & Exemption/);

    // Export Markdown : masque le salon exempte prive secret-staff pour modManageGuild sans ViewChannel
    const expMod = await serverExport.buildServerExport({
      guild,
      member: modManageGuild,
      client: { user: { username: 'CIVIS' } },
    });
    assert.match(expMod.markdown, /Alerte & Exemption/);
    assert.doesNotMatch(expMod.markdown, /secret-staff/);
    assert.match(expMod.markdown, /1 privé\(s\)/);

    // Guide /import et format.js
    const guide = planImport.buildAiJsonGuideMarkdown();
    assert.match(guide, /create_automod_rule/);
    assert.match(guide, /archive_automod_rule/);
    assert.match(buildActionPrefix('archive_automod_rule', { rule: 'Anti-Spam' }), /regle "Anti-Spam"/);
    assert.match(formatActionPill('delete_automod_rule', { rule: 'Anti-Spam' }), /Anti-Spam/);
  });

  it('/export detaille les regles AutoMod (configuration, mots-cles, regex, exceptions, sanctions) tout en protegeant les salons prives', async () => {
    const guild = makeGuild({ id: 'guild-export-am-1' });
    const owner = makeMember({ id: 'owner-1', highestPosition: 99 });
    const modManageGuild = makeMember({
      id: 'mod-mg-exp',
      perms: ['ManageGuild'],
      highestPosition: 20,
    });
    const regularMember = makeMember({
      id: 'user-std-exp',
      perms: ['ViewChannel', 'SendMessages'],
      highestPosition: 1,
    });

    const catPublic = guild._addChannel({
      chanId: '800000000000000070',
      chanName: 'Discussions',
      type: ChannelType.GuildCategory,
    });
    const pubChan = guild._addChannel({
      chanId: '800000000000000071',
      chanName: 'general',
      parent: catPublic,
    });
    const secretAlertChan = guild._addChannel({
      chanId: '800000000000000072',
      chanName: 'logs-automod-secret',
      privateHidden: true,
    });
    const secretExemptChan = guild._addChannel({
      chanId: '800000000000000073',
      chanName: 'salon-vip-secret',
      privateHidden: true,
    });
    const staffRole = guild._addRole({ roleId: '900000000000000070', roleName: 'Equipe' });

    guild._seedAutoModRule({
      id: '700000000000000701',
      name: 'Filtre Liens & Arnaques',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.Keyword,
      triggerMetadata: {
        keywordFilter: ['free-nitro', 'discord.gg/*'],
        regexPatterns: ['https?://[^\\s]{2,5}`test`'],
        allowList: ['discord.gg/furcitivas'],
      },
      actions: [
        {
          type: AutoModerationActionType.BlockMessage,
          metadata: { customMessage: 'Lien suspect bloque par AutoMod.' },
        },
        {
          type: AutoModerationActionType.SendAlertMessage,
          metadata: { channel: secretAlertChan.id },
        },
        {
          type: AutoModerationActionType.Timeout,
          metadata: { durationSeconds: 300 },
        },
      ],
      exemptRoles: [staffRole.id],
      exemptChannels: [pubChan.id, catPublic.id, secretExemptChan.id],
    });

    guild._seedAutoModRule({
      id: '700000000000000702',
      name: 'Langage & Insultes',
      enabled: true,
      triggerType: AutoModerationRuleTriggerType.KeywordPreset,
      triggerMetadata: {
        presets: [
          AutoModerationRuleKeywordPresetType.Profanity,
          AutoModerationRuleKeywordPresetType.Slurs,
        ],
        allowList: ['mot-tolere'],
      },
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });

    guild._seedAutoModRule({
      id: '700000000000000703',
      name: '[Archivé] Anti-Mentions',
      enabled: false,
      triggerType: AutoModerationRuleTriggerType.MentionSpam,
      triggerMetadata: {
        mentionTotalLimit: 6,
        mentionRaidProtectionEnabled: true,
      },
      actions: [{ type: AutoModerationActionType.BlockMessage }],
    });

    // 1. Administrateur / Proprietaire : voit la configuration complete, mots-cles, regex, exceptions et sanctions
    const expOwner = await serverExport.buildServerExport({
      guild,
      member: owner,
      client: { user: { username: 'CIVIS' } },
    });
    const ownerMd = expOwner.markdown;
    assert.match(ownerMd, /#### Détail des règles AutoMod/);
    assert.match(ownerMd, /\*\*Filtre Liens & Arnaques\*\* \(`ID : 700000000000000701` — Active\)/);
    assert.match(ownerMd, /\*\*Configuration\*\* : Déclencheur Mots-clés \(`Keyword`\) \(`keyword`\)/);
    assert.match(ownerMd, /Envoi de message \(MessageSend\)/);
    assert.match(ownerMd, /\*\*Mots-clés \(2\)\*\* : `free-nitro`, `discord\.gg\/\*`/);
    assert.match(ownerMd, /\*\*Expressions régulières \/ Regex \(1\)\*\* : `` https\?:\/\/\[\^\\s\]\{2,5\}`test` ``/);
    assert.match(ownerMd, /\*\*Exceptions \(`allow_list`, 1\)\*\* : `discord\.gg\/furcitivas`/);
    assert.match(ownerMd, /Message personnalisé : `Lien suspect bloque par AutoMod\.`/);
    assert.match(ownerMd, /Alerte salon : #logs-automod-secret \(`800000000000000072`\)/);
    assert.match(ownerMd, /Exclusion temporaire \(Timeout\) : `300s` \(5 min\)/);
    assert.match(ownerMd, /\*\*Rôles exemptés \(1\)\*\* : Equipe \(`900000000000000070`\)/);
    assert.match(ownerMd, /#general \(`800000000000000071`\), Discussions \(catégorie\) \(`800000000000000070`\), #salon-vip-secret \(`800000000000000073`\)/);
    assert.match(ownerMd, /\*\*Listes prédéfinies \(2\)\*\* : Grossieretes \(Profanity\) \(`profanity`\), Injures \/ Haine \(Slurs\) \(`slurs`\)/);
    assert.match(ownerMd, /\*\*Exceptions \(`allow_list`, 1\)\*\* : `mot-tolere`/);
    assert.match(ownerMd, /\*\*Limite de mentions\*\* : `6` mention\(s\) par message/);
    assert.match(ownerMd, /\*\*Protection raid de mentions\*\* : Activée/);
    assert.match(ownerMd, /\[Archivé\] Anti-Mentions.*Archivée/);

    // 2. Moderateur ManageGuild sans acces aux salons prives : voit filtres/sanctions sans aucune fuite des noms ni IDs prives
    const expMod = await serverExport.buildServerExport({
      guild,
      member: modManageGuild,
      client: { user: { username: 'CIVIS' } },
    });
    const modMd = expMod.markdown;
    assert.match(modMd, /free-nitro/);
    assert.match(modMd, /Alerte salon : \*\(salon privé masqué\)\*/);
    assert.match(modMd, /\(\+ 1 salon\(s\) privé\(s\) masqué\(s\)\)/);
    assert.doesNotMatch(modMd, /logs-automod-secret/);
    assert.doesNotMatch(modMd, /800000000000000072/);
    assert.doesNotMatch(modMd, /salon-vip-secret/);
    assert.doesNotMatch(modMd, /800000000000000073/);

    // 3. Membre standard sans ManageGuild : aucune section AutoMod ni fuite de mots-cles
    const expRegular = await serverExport.buildServerExport({
      guild,
      member: regularMember,
      client: { user: { username: 'CIVIS' } },
    });
    assert.doesNotMatch(expRegular.markdown, /Règles AutoMod/);
    assert.doesNotMatch(expRegular.markdown, /free-nitro/);
  });
});
