const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AuditLogEvent,
  ChannelType,
  Collection,
  PermissionFlagsBits,
  PermissionsBitField,
} = require('discord.js');

const llm = require('../src/agent/llm');
const brain = require('../src/agent/brain');
const memory = require('../src/agent/memory');
const rateLimit = require('../src/agent/rate-limit');
const antiNuke = require('../src/agent/anti-nuke');
const planner = require('../src/agent/planner');
const colors = require('../src/agent/colors');
const userKeys = require('../src/agent/user-keys');
const apiUsage = require('../src/agent/api-usage');
const { executeTool, executeUndoAction } = require('../src/agent/tool-executor');
const { handleInteraction } = require('../src/discord/commands');
const registerEvents = require('../src/discord/events');
const plans = require('../src/discord/plans');
const approvals = require('../src/discord/approvals');
const userApp = require('../src/discord/user-app');
const planImport = require('../src/discord/plan-import');
const auditSuggestions = require('../src/discord/audit-suggestions');
const logsPanel = require('../src/discord/logs-panel');
const suggestionsPanel = require('../src/discord/suggestions-panel');
const { sanitizePublicError } = require('../src/discord/format');
const {
  V2_FLAG,
  V2_EPHEMERAL_FLAGS,
  extractV2Text,
} = require('../src/discord/ui-v2');

const origLlmChat = llm.chat;
const origUserKeysGetConfig = userKeys.getUserConfig;

afterEach(() => {
  llm.chat = origLlmChat;
  userKeys.getUserConfig = origUserKeysGetConfig;
  llm.defaultLocalQueue.reset();
  antiNuke.clearAll();
  rateLimit.clearAll();
  plans.clearAllPendingPlans();
  approvals.clearAllPending();
  auditSuggestions.clearAll();
  userApp.clearAllPending();
  apiUsage.setUsageFileForTests(null);
});

describe('Durcissements securite pre-publication GitHub CIVIS', () => {
  it('1. /ask public bascule automatiquement en ephemere sur donnees privees sans polluer la memoire salon', async () => {
    userKeys.getUserConfig = () => null;
    const chId = 'chan-prepub-priv-1';
    memory.clearHistory(chId);

    const everyoneRole = {
      id: 'g-priv-1',
      name: '@everyone',
      position: 0,
      permissions: new PermissionsBitField(['ViewChannel', 'SendMessages']),
    };
    const pubChan = {
      id: chId,
      name: 'general',
      type: ChannelType.GuildText,
      parent: null,
      rateLimitPerUser: 0,
      nsfw: false,
      permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
    };
    const staffChan = {
      id: 'chan-staff-secret',
      name: 'incidents-direction',
      type: ChannelType.GuildText,
      parent: null,
      rateLimitPerUser: 0,
      nsfw: false,
      permissionsFor: (target) => {
        if (target?.id === 'admin-priv-1' || target?.id === 'admin-priv-2' || target?.id === 'bot-1') {
          return new PermissionsBitField(['ViewChannel', 'SendMessages']);
        }
        return new PermissionsBitField([]);
      },
    };
    const guild = {
      id: 'g-priv-1',
      name: 'Serveur Test Priv',
      ownerId: 'owner-1',
      roles: {
        everyone: everyoneRole,
        cache: new Collection([[everyoneRole.id, everyoneRole]]),
      },
      channels: {
        cache: new Collection([
          [pubChan.id, pubChan],
          [staffChan.id, staffChan],
        ]),
      },
      members: {
        me: {
          id: 'bot-1',
          permissions: new PermissionsBitField(['Administrator']),
          roles: { highest: { position: 90 } },
        },
      },
    };
    const adminMember = {
      id: 'admin-priv-1',
      displayName: 'Admin',
      permissions: new PermissionsBitField(['Administrator']),
      roles: { highest: { position: 50 } },
    };
    const stdMember = {
      id: 'member-std-1',
      displayName: 'Membre',
      permissions: new PermissionsBitField(['ViewChannel', 'SendMessages']),
      roles: { highest: { position: 1 } },
    };

    llm.chat = async (msgs) => {
      const last = msgs[msgs.length - 1]?.content || '';
      if (last.includes('[Resultat de l outil list_channels]')) {
        return {
          content: 'Salons disponibles :\n' + last,
          stats: { elapsedMs: 10, source: 'local', model: 'gemma3:1B' },
        };
      }
      return {
        content: '{"tool":"list_channels","args":{}}',
        stats: { elapsedMs: 10, source: 'local', model: 'gemma3:1B' },
      };
    };

    // Admin sur /ask sans prive:true -> doit basculer automatiquement en followUp ephemere + deleteReply
    const followUps = [];
    const edits = [];
    let deletedPublicPlaceholder = false;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild,
      guildId: guild.id,
      channel: pubChan,
      channelId: chId,
      user: { id: adminMember.id, username: 'Admin' },
      member: adminMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Liste tous les salons du serveur' : null),
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      followUp: async (p) => followUps.push(p),
      deleteReply: async () => {
        deletedPublicPlaceholder = true;
      },
      editReply: async (p) => edits.push(p),
    });

    assert.equal(deletedPublicPlaceholder, true);
    assert.equal(edits.length, 0);
    assert.equal(followUps.length, 1);
    assert.equal(followUps[0].flags, V2_EPHEMERAL_FLAGS);
    const ephText = extractV2Text(followUps[0]);
    assert.match(ephText, /basculée automatiquement en éphémère/i);
    assert.match(ephText, /incidents-direction/);

    // La memoire partagée du salon ne doit PAS contenir le nom du salon prive
    const sharedMsgs = memory.formatForLLM(chId, 'sys');
    assert.equal(
      sharedMsgs.some((m) => String(m.content || '').includes('incidents-direction')),
      false
    );

    // Membre standard ne voit que #general -> reste public via editReply
    const stdFollowUps = [];
    const stdEdits = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild,
      guildId: guild.id,
      channel: pubChan,
      channelId: chId,
      user: { id: stdMember.id, username: 'Membre' },
      member: stdMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Liste les salons' : null),
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      followUp: async (p) => stdFollowUps.push(p),
      deleteReply: async () => {},
      editReply: async (p) => stdEdits.push(p),
    });
    assert.equal(stdFollowUps.length, 0);
    assert.equal(stdEdits.length, 1);
    assert.equal(stdEdits[0].flags, V2_FLAG);
    assert.doesNotMatch(extractV2Text(stdEdits[0]), /incidents-direction/);

    // AutoMod : toujours considere prive -> bascule ephemere
    guild.autoModerationRules = {
      fetch: async () =>
        new Collection([
          [
            'am-1',
            {
              id: 'am-1',
              name: 'FiltreSecret',
              enabled: true,
              eventType: 1,
              triggerType: 1,
              triggerMetadata: { keywordFilter: ['mot-secret-interne'] },
              actions: [{ type: 1 }],
              exemptRoles: new Collection(),
              exemptChannels: new Collection(),
            },
          ],
        ]),
    };
    llm.chat = async (msgs) => {
      const last = msgs[msgs.length - 1]?.content || '';
      if (last.includes('[Resultat de l outil list_automod_rules]')) {
        return { content: last, stats: { elapsedMs: 5, source: 'local', model: 'gemma3:1B' } };
      }
      return {
        content: '{"tool":"list_automod_rules","args":{}}',
        stats: { elapsedMs: 5, source: 'local', model: 'gemma3:1B' },
      };
    };
    const amFollowUps = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild,
      guildId: guild.id,
      channel: pubChan,
      channelId: chId,
      user: { id: 'admin-priv-2', username: 'Admin2' },
      member: adminMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Liste les regles automod' : null),
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      followUp: async (p) => amFollowUps.push(p),
      deleteReply: async () => {},
      editReply: async () => {},
    });
    assert.equal(amFollowUps.length, 1);
    assert.equal(amFollowUps[0].flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(amFollowUps[0]), /FiltreSecret/);
    assert.equal(
      memory
        .formatForLLM(chId, 'sys')
        .some((m) => String(m.content || '').includes('FiltreSecret')),
      false
    );

    memory.clearHistory(chId);
  });

  it('2. @CIVIS en salon public envoie en MP sur donnees privees et bloque si MP fermes', async () => {
    userKeys.getUserConfig = () => null;
    const chId = 'chan-prepub-mention-1';
    memory.clearHistory(chId);

    const handlers = {};
    const mockClient = {
      user: { id: 'bot-mention-1', tag: 'CIVIS#0001' },
      once: () => {},
      on: (ev, fn) => {
        handlers[ev] = fn;
      },
    };
    registerEvents(mockClient);

    const everyoneRole = {
      id: 'g-m-1',
      name: '@everyone',
      position: 0,
      permissions: new PermissionsBitField(['ViewChannel']),
    };
    const staffChan = {
      id: 'ch-staff-m',
      name: 'vault-staff',
      type: ChannelType.GuildText,
      parent: null,
      permissionsFor: (target) =>
        target?.id === 'g-m-1'
          ? new PermissionsBitField([])
          : new PermissionsBitField(['ViewChannel']),
    };
    const pubChan = {
      id: chId,
      name: 'general',
      type: ChannelType.GuildText,
      parent: null,
      permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
    };
    const guild = {
      id: 'g-m-1',
      name: 'Guild Mention',
      ownerId: 'owner-1',
      roles: {
        everyone: everyoneRole,
        cache: new Collection([[everyoneRole.id, everyoneRole]]),
      },
      channels: {
        cache: new Collection([
          [pubChan.id, pubChan],
          [staffChan.id, staffChan],
        ]),
      },
    };

    llm.chat = async (msgs) => {
      const last = msgs[msgs.length - 1]?.content || '';
      if (last.includes('[Resultat de l outil list_channels]')) {
        return { content: 'Salons : ' + last, stats: { elapsedMs: 5, source: 'local' } };
      }
      return { content: '{"tool":"list_channels","args":{}}', stats: { elapsedMs: 5 } };
    };

    const dmSentPayloads = [];
    const publicReplies = [];
    await handlers.messageCreate({
      content: `<@${mockClient.user.id}> liste les salons`,
      guild,
      channel: pubChan,
      mentions: { has: () => true },
      author: {
        id: 'u-mention-dm-ok',
        username: 'AdminDM',
        bot: false,
        send: async (p) => dmSentPayloads.push(p),
      },
      member: {
        id: 'u-mention-dm-ok',
        displayName: 'AdminDM',
        permissions: new PermissionsBitField(['Administrator']),
      },
      reply: async (p) => publicReplies.push(p),
    });

    assert.equal(dmSentPayloads.length, 1);
    assert.match(extractV2Text(dmSentPayloads[0]), /vault-staff/);
    assert.equal(publicReplies.length, 1);
    assert.doesNotMatch(extractV2Text(publicReplies[0]), /vault-staff/);
    assert.match(extractV2Text(publicReplies[0]), /message privé/);

    // MP fermes -> aucune fuite en public
    const closedReplies = [];
    await handlers.messageCreate({
      content: `<@${mockClient.user.id}> liste les salons`,
      guild,
      channel: pubChan,
      mentions: { has: () => true },
      author: {
        id: 'u-mention-dm-closed',
        username: 'AdminClosed',
        bot: false,
        send: async () => {
          throw new Error('Cannot send messages to this user');
        },
      },
      member: {
        id: 'u-mention-dm-closed',
        displayName: 'AdminClosed',
        permissions: new PermissionsBitField(['Administrator']),
      },
      reply: async (p) => closedReplies.push(p),
    });
    assert.equal(closedReplies.length, 1);
    assert.doesNotMatch(extractV2Text(closedReplies[0]), /vault-staff/);
    assert.match(extractV2Text(closedReplies[0]), /prive:true/);

    memory.clearHistory(chId);
  });

  it('3. File LLM locale (serialisation, LOCAL_QUEUE_FULL, LOCAL_QUEUE_TIMEOUT, signal timeout) et withPinnedCustomFetch fail-closed', async () => {
    const q = llm.createLocalLlmQueue({ maxConcurrent: 1, maxQueue: 1, maxWaitMs: 500 });
    let releaseFirst;
    const firstGate = new Promise((r) => {
      releaseFirst = r;
    });
    let secondStarted = false;

    const p1 = q.run(async () => {
      await firstGate;
      return 'one';
    });
    const p2 = q.run(async () => {
      secondStarted = true;
      return 'two';
    });

    assert.equal(secondStarted, false);
    assert.deepEqual(q.getStatus(), { active: 1, queued: 1, maxConcurrent: 1, maxQueue: 1 });

    // 3e tache rejetee immediatement car maxQueue = 1
    await assert.rejects(
      () => q.run(async () => 'three'),
      (err) => {
        assert.equal(err.code, 'LOCAL_QUEUE_FULL');
        assert.equal(err.status, 503);
        assert.match(sanitizePublicError(err), /saturé/);
        return true;
      }
    );

    releaseFirst();
    assert.deepEqual(await Promise.all([p1, p2]), ['one', 'two']);

    // Test timeout dans la file
    const qTimeout = llm.createLocalLlmQueue({ maxConcurrent: 1, maxQueue: 2, maxWaitMs: 25 });
    let relHold;
    const hold = new Promise((r) => {
      relHold = r;
    });
    const holder = qTimeout.run(() => hold);
    await assert.rejects(
      () => qTimeout.run(async () => 'late'),
      (err) => err.code === 'LOCAL_QUEUE_TIMEOUT' && err.status === 503
    );
    relHold();
    await holder;

    // llm.chat transmet AbortSignal par defaut via DEFAULT_LOCAL_TIMEOUT_MS > 0
    assert.ok(llm.DEFAULT_LOCAL_TIMEOUT_MS > 0);
    let capturedSignal = null;
    const chatRes = await llm.chat([{ role: 'user', content: 'ping' }], {
      fetchFn: async (_url, opts) => {
        capturedSignal = opts.signal;
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ choices: [{ message: { content: 'pong' } }] });
          },
        };
      },
    });
    assert.equal(chatRes.content, 'pong');
    assert.ok(capturedSignal instanceof AbortSignal);

    // withPinnedCustomFetch fail-closed si undici absent pour provider === 'custom'
    let runnerCalled = false;
    await assert.rejects(
      () =>
        llm.withPinnedCustomFetch(
          {
            provider: 'custom',
            baseUrl: 'https://custom.example.com/v1',
            apiKey: 'sk-12345678',
          },
          {
            lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
            undiciImpl: null,
          },
          async () => {
            runnerCalled = true;
            return 'should-not-run';
          }
        ),
      /anti-SSRF/i
    );
    assert.equal(runnerCalled, false);
  });

  it('4. plans.handlePlanModal applique rateLimit et bloque apres MAX_PLAN_REVISIONS', async () => {
    const guild = {
      id: 'g-plan-rl',
      name: 'GuildPlanRL',
      ownerId: 'owner-1',
      channels: { cache: new Collection() },
      roles: { cache: new Collection() },
      members: {
        me: {
          id: 'bot-1',
          permissions: new PermissionsBitField(['Administrator']),
          roles: { highest: { position: 90 } },
        },
      },
    };
    const member = {
      id: 'req-rl-1',
      user: { id: 'req-rl-1' },
      permissions: new PermissionsBitField([]),
      roles: { highest: { position: 1 } },
    };
    const chan = {
      id: 'ch-p1',
      name: 'general',
      type: ChannelType.GuildText,
      isTextBased: () => true,
      isThread: () => false,
      send: async () => ({ id: 'msg-p', edit: async () => {} }),
    };
    const analyzed = planner.validateAndAnalyzePlan(
      { summary: 'Plan initial', steps: [{ tool: 'create_channel', args: { name: 'a' } }] },
      guild,
      member
    );
    const planId = await plans.createPlanRequest({
      interaction: {
        client: { user: { id: 'bot-1' } },
        editReply: async () => ({ id: 'msg-p1', edit: async () => {} }),
      },
      channel: chan,
      guild,
      requester: { id: member.id },
      requesterMember: member,
      plan: analyzed.plan,
      security: analyzed.security,
      userText: 'cree salon',
      timeoutMs: 60_000,
      revisePlanFn: async () => ({
        ok: true,
        plan: analyzed.plan,
        security: analyzed.security,
        stats: { elapsedMs: 5 },
      }),
    });

    const mkModal = () => {
      const replies = [];
      return {
        customId: 'plan:revise:' + planId,
        guild,
        channel: chan,
        user: { id: member.id },
        member,
        fields: { getTextInputValue: () => 'Modifie' },
        deferUpdate: async () => {},
        editReply: async () => ({}),
        followUp: async () => {},
        reply: async (p) => replies.push(p),
        replies,
      };
    };

    // 1re revision passe
    await plans.handlePlanModal(mkModal());
    // 2e revision immediate -> bloquee par rateLimit
    const fastModal = mkModal();
    await plans.handlePlanModal(fastModal);
    assert.equal(fastModal.replies.length, 1);
    assert.equal(fastModal.replies[0].flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(fastModal.replies[0]), /Un instant/);

    // En simulant la fin du cooldown entre chaque revision, la (MAX+1)e doit etre bloquee
    for (let i = 1; i < plans.MAX_PLAN_REVISIONS; i += 1) {
      rateLimit.clearAll();
      await plans.handlePlanModal(mkModal());
    }
    rateLimit.clearAll();
    const overLimitModal = mkModal();
    await plans.handlePlanModal(overLimitModal);
    assert.equal(overLimitModal.replies.length, 1);
    assert.match(extractV2Text(overLimitModal.replies[0]), /Limite de révisions atteinte/);
  });

  it('5. executeUndoAction verifie targetRoles, roles critiques Onboarding et overwrites de salons', async () => {
    const everyoneRole = {
      id: 'g-undo-1',
      name: '@everyone',
      position: 0,
      permissions: new PermissionsBitField(['ViewChannel']),
    };
    const highRole = {
      id: 'r-high',
      name: 'HighRole',
      position: 40,
      managed: false,
      permissions: new PermissionsBitField(['SendMessages']),
    };
    const adminCritRole = {
      id: 'r-crit',
      name: 'PromuAdmin',
      position: 5,
      managed: false,
      permissions: new PermissionsBitField(['Administrator']),
    };
    const modMember = {
      id: 'mod-undo',
      permissions: new PermissionsBitField(['ManageGuild', 'ManageChannels', 'ManageRoles']),
      roles: { highest: { position: 20 } },
    };
    const guild = {
      id: 'g-undo-1',
      name: 'UndoGuild',
      ownerId: 'owner-1',
      features: ['COMMUNITY'],
      editOnboardingCalls: 0,
      roles: {
        everyone: everyoneRole,
        cache: new Collection([
          [everyoneRole.id, everyoneRole],
          [highRole.id, highRole],
          [adminCritRole.id, adminCritRole],
        ]),
      },
      channels: {
        cache: new Collection([
          [
            'ch-u1',
            {
              id: 'ch-u1',
              name: 'salon',
              type: ChannelType.GuildText,
              permissionsFor: () =>
                new PermissionsBitField(['ViewChannel', 'ManageChannels', 'ManageRoles']),
              permissionOverwrites: { cache: new Collection() },
              edit: async () => {
                throw new Error('Should not edit');
              },
            },
          ],
        ]),
        create: async () => {
          throw new Error('Should not create');
        },
      },
      members: {
        me: {
          id: 'bot-1',
          permissions: new PermissionsBitField(['Administrator']),
          roles: { highest: { position: 90 } },
        },
      },
      editOnboarding: async () => {
        guild.editOnboardingCalls += 1;
      },
    };

    // restore_onboarding avec role > hierarchie du membre -> bloque
    const highUndo = await executeUndoAction(
      guild,
      {
        kind: 'restore_onboarding',
        prevState: {
          enabled: true,
          prompts: [{ title: 'Q', options: [{ title: 'Opt', roles: [highRole.id], channels: [] }] }],
          defaultChannels: [],
        },
      },
      { member: modMember }
    );
    assert.equal(highUndo.ok, false);
    assert.match(highUndo.error, /hierarchie/i);

    // restore_onboarding avec role ayant recu Administrator -> bloque par validateSelfAssignableRoles
    const critUndo = await executeUndoAction(
      guild,
      {
        kind: 'restore_onboarding',
        prevState: {
          enabled: true,
          prompts: [
            { title: 'Q', options: [{ title: 'Opt', roles: [adminCritRole.id], channels: [] }] },
          ],
          defaultChannels: [],
        },
      },
      { member: modMember }
    );
    assert.equal(critUndo.ok, false);
    assert.equal(critUndo.securityAlert, true);
    assert.match(critUndo.error, /critique/i);
    assert.equal(guild.editOnboardingCalls, 0);

    // restore_channel avec permissionOverwrites ciblant un role au-dessus ou une permission non detenue -> bloque
    const restCh = await executeUndoAction(
      guild,
      {
        kind: 'restore_channel',
        channelId: 'ch-u1',
        prevState: {
          parent: null,
          permissionOverwrites: [
            { id: everyoneRole.id, allow: [PermissionFlagsBits.BanMembers], deny: [] },
          ],
        },
      },
      { member: modMember }
    );
    assert.equal(restCh.ok, false);
    assert.match(restCh.error, /BanMembers/);

    // recreate_channel avec permissionOverwrites ciblant un role hors hierarchie -> bloque
    const recCh = await executeUndoAction(
      guild,
      {
        kind: 'recreate_channel',
        snapshot: {
          name: 'secret',
          type: ChannelType.GuildText,
          permissionOverwrites: [
            { id: highRole.id, allow: [PermissionFlagsBits.ViewChannel], deny: [] },
          ],
        },
      },
      { member: modMember }
    );
    assert.equal(recCh.ok, false);
    assert.match(recCh.error, /hierarchie/i);
  });

  it('6. approvals auto-archivage re-verifie lockout, depart serveur, perte de droits et anti-rafale', async () => {
    const mkSetup = () => {
      const targetCh = {
        id: 'ch-target-a',
        name: 'cible',
        type: ChannelType.GuildText,
        deleted: false,
        editCalls: 0,
        permissionOverwrites: [],
        permissionsFor: (m) => m?.permissions || new PermissionsBitField([]),
        edit: async () => {
          targetCh.editCalls += 1;
        },
      };
      const membersMap = new Map();
      const guild = {
        id: 'g-app-' + Math.random().toString(36).slice(2, 8),
        name: 'AppGuild',
        ownerId: 'owner-1',
        channels: {
          cache: new Collection([[targetCh.id, targetCh]]),
          create: async (opts) => {
            const cat = { id: 'cat-arch', name: opts.name, type: ChannelType.GuildCategory };
            guild.channels.cache.set(cat.id, cat);
            return cat;
          },
        },
        roles: { cache: new Collection() },
        members: {
          me: {
            id: 'bot-1',
            permissions: new PermissionsBitField(['Administrator']),
            roles: { highest: { position: 90 } },
          },
          fetch: async (id) => {
            if (!membersMap.has(id)) throw new Error('Unknown member');
            return membersMap.get(id);
          },
        },
        _membersMap: membersMap,
      };
      return { guild, targetCh };
    };

    const runTimeoutCase = async (guild, memberInGuild) => {
      if (memberInGuild) guild._membersMap.set(memberInGuild.id, memberInGuild);
      let editedPayload = null;
      await approvals.createApprovalRequest({
        interaction: {
          client: { user: { id: 'bot-1' } },
          editReply: async () => ({
            id: 'm-1',
            edit: async (p) => {
              editedPayload = p;
            },
          }),
        },
        channel: { id: 'ch-logs-a', name: 'logs' },
        guild,
        requester: { id: 'mod-a' },
        approval: {
          kind: 'confirm_delete',
          title: 'Supprimer #cible',
          toolName: 'delete_channel',
          onTimeoutAction: 'archive_channel',
          targetChannelId: 'ch-target-a',
        },
        timeoutMs: 25,
      });
      await new Promise((r) => setTimeout(r, 65));
      return editedPayload;
    };

    // Cas A : verrouille Anti-Nuke pendant le delai
    {
      const { guild, targetCh } = mkSetup();
      const mod = {
        id: 'mod-a',
        permissions: new PermissionsBitField(['ManageChannels']),
        roles: { highest: { position: 10 } },
      };
      antiNuke.triggerLockout(guild.id, 'mod-a', 'Activite suspecte');
      const payload = await runTimeoutCase(guild, mod);
      assert.equal(targetCh.editCalls, 0);
      assert.match(extractV2Text(payload), /verrouille par l anti-nuke/i);
    }

    // Cas B : membre quitte le serveur pendant le delai
    {
      const { guild, targetCh } = mkSetup();
      const payload = await runTimeoutCase(guild, null);
      assert.equal(targetCh.editCalls, 0);
      assert.match(extractV2Text(payload), /n est plus membre du serveur/i);
    }

    // Cas C : permissions retirees pendant le delai
    {
      const { guild, targetCh } = mkSetup();
      const demoted = {
        id: 'mod-a',
        permissions: new PermissionsBitField([]),
        roles: { highest: { position: 1 } },
      };
      const payload = await runTimeoutCase(guild, demoted);
      assert.equal(targetCh.editCalls, 0);
      assert.match(extractV2Text(payload), /Permission\(s\) requise\(s\)/i);
    }

    // Cas D : rafale declenchee AVANT execution d'archivage
    {
      const { guild, targetCh } = mkSetup();
      const mod = {
        id: 'mod-a',
        permissions: new PermissionsBitField(['ManageChannels']),
        roles: { highest: { position: 10 } },
      };
      for (let i = 0; i < 4; i += 1) {
        antiNuke.recordBurstActivity(guild, mod, { toolName: 'archive_channel' });
      }
      const payload = await runTimeoutCase(guild, mod);
      assert.equal(targetCh.editCalls, 0);
      assert.match(extractV2Text(payload), /anti-rafale/i);
    }
  });

  it('7. Telechargements HTTP (userApp, planImport, App Directory) coupent les flux surdimensionnes sans Content-Length', async () => {
    const mkOversizedStream = (bytes) =>
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes).fill(65));
          controller.close();
        },
      });

    const attRes = await userApp.fetchTextAttachment(
      {
        name: 'bomb.txt',
        contentType: 'text/plain',
        size: 100,
        url: 'https://cdn.discordapp.com/attachments/1/2/bomb.txt',
      },
      {
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          body: mkOversizedStream(260 * 1024),
        }),
      }
    );
    assert.equal(attRes.ok, false);
    assert.match(attRes.error, /volumineux/i);

    const impRes = await planImport.fetchAttachmentText(
      {
        name: 'bomb.json',
        contentType: 'application/json',
        size: 100,
        url: 'https://cdn.discordapp.com/attachments/1/2/bomb.json',
      },
      {
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          body: mkOversizedStream(260 * 1024),
        }),
      }
    );
    assert.equal(impRes.ok, false);
    assert.match(impRes.error, /volumineux/i);

    const appDirRes = await executeTool(
      'search_app_directory',
      { query: 'bot' },
      {
        guild: null,
        mode: 'chat',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          body: mkOversizedStream(520 * 1024),
        }),
      }
    );
    assert.equal(appDirRes.ok, false);
    assert.match(appDirRes.error, /trop volumineuse/i);
  });

  it('8. Suggestions proactives n utilisent jamais la cle API personnelle d un membre', async () => {
    userKeys.getUserConfig = () => ({
      provider: 'openai',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-personal-never-use',
    });

    const seenConfigs = [];
    const res = await planner.buildProactivePlanFromAudit({
      auditSummary: 'Creation du salon #annonces',
      actorName: 'Mod',
      guild: {
        id: 'g-proactive-nokey',
        name: 'GuildP',
        ownerId: 'owner-1',
        channels: { cache: new Collection() },
        roles: { cache: new Collection() },
        members: { me: { permissions: new PermissionsBitField(['Administrator']) } },
      },
      member: { id: 'mod-key-1', permissions: new PermissionsBitField(['Administrator']) },
      authorId: 'mod-key-1',
      chatFn: async (_msgs, opts) => {
        seenConfigs.push(opts.userConfig);
        return {
          content: '{"suggest":false,"reason":"ok"}',
          stats: { elapsedMs: 5, source: 'local' },
        };
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(seenConfigs, [null]);

    // Verifie aussi que createAuditSuggestionsManager passe userConfig: null tout en gardant authorId
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-audit-nokey-'));
    try {
      const store = auditSuggestions.createGuildSuggestionsStore(tmpDir);
      const sugCh = {
        id: 'ch-sug-1',
        name: 'suggestions',
        type: ChannelType.GuildText,
        isTextBased: () => true,
        isThread: () => false,
        permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
        send: async () => ({ id: 'msg-sug-1' }),
      };
      const guild = {
        id: 'g-audit-mgr',
        name: 'GuildMgr',
        ownerId: 'owner-1',
        channels: { cache: new Collection([[sugCh.id, sugCh]]) },
        roles: { cache: new Collection() },
        members: { cache: new Collection() },
      };
      store.setSuggestionChannel(guild.id, sugCh.id, 'owner-1');
      store.setCooldown(guild.id, 10, 'owner-1');

      const seenParams = [];
      const mgr = auditSuggestions.createAuditSuggestionsManager({
        store,
        debounceMs: 20,
        plannerFn: async (params) => {
          seenParams.push({ authorId: params.authorId, userConfig: params.userConfig });
          return { ok: true, suggest: false, reason: 'ok' };
        },
      });
      mgr.handleAuditLogEntry(
        {
          action: AuditLogEvent.ChannelCreate,
          executorId: 'mod-key-1',
          executor: { id: 'mod-key-1', username: 'Mod' },
          targetId: 'ch-x',
          target: { id: 'ch-x', name: 'x' },
        },
        guild,
        { user: { id: 'bot-1' } }
      );
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(seenParams, [{ authorId: 'mod-key-1', userConfig: null }]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('9. logs-panel et suggestions-panel refusent salon prive, vocal et hors serveur', async () => {
    const hiddenTextChan = {
      id: 'ch-hidden',
      guildId: 'g-panel-1',
      name: 'secret-staff',
      type: ChannelType.GuildText,
      isTextBased: () => true,
      permissionsFor: () => new PermissionsBitField([]),
    };
    const voiceChan = {
      id: 'ch-voice',
      guildId: 'g-panel-1',
      name: 'Vocal',
      type: ChannelType.GuildVoice,
      isTextBased: () => false,
      permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
    };
    const otherGuildChan = {
      id: 'ch-foreign',
      guildId: 'g-other',
      name: 'autre-serv',
      type: ChannelType.GuildText,
      isTextBased: () => true,
      permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
    };
    const guild = {
      id: 'g-panel-1',
      name: 'GuildPanel',
      ownerId: 'owner-1',
      members: {
        me: {
          permissions: new PermissionsBitField(['ViewAuditLog', 'SendMessages']),
        },
      },
      channels: {
        cache: new Collection([
          [hiddenTextChan.id, hiddenTextChan],
          [voiceChan.id, voiceChan],
          [otherGuildChan.id, otherGuildChan],
        ]),
        fetch: async (id) => guild.channels.cache.get(id) || null,
      },
    };
    const manageMember = {
      id: 'mgr-1',
      permissions: new PermissionsBitField(['ManageGuild']),
      roles: { highest: { position: 10 } },
    };

    for (const [panelName, handler] of [
      ['logs', (i) => logsPanel.handleLogsSelect(i)],
      ['suggestions', (i) => suggestionsPanel.handleSuggestionsSelect(i)],
    ]) {
      for (const [cid, expectedRe] of [
        [hiddenTextChan.id, /Accès refusé/i],
        [voiceChan.id, /Type de salon invalide/i],
        [otherGuildChan.id, /Salon invalide/i],
      ]) {
        const updates = [];
        await handler({
          customId: `${panelName}:select:channel`,
          values: [cid],
          guild,
          member: manageMember,
          user: { id: manageMember.id },
          client: { user: { id: 'bot-1' } },
          update: async (p) => updates.push(p),
        });
        assert.equal(updates.length, 1);
        assert.match(extractV2Text(updates[0]), expectedRe);
      }
    }
  });

  it('10. Durcissements colors, user-keys, api-usage et planner.buildGuildContext', () => {
    // Prototype lookup dans colors.js
    assert.equal(colors.parseNamedColor('constructor'), null);
    assert.equal(colors.parseNamedColor('toString'), null);
    assert.equal(colors.parseNamedColor('rouge'), 0xff0000);

    // Validation du modele dans setUserConfig
    const tmpKeyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-key-model-'));
    try {
      const store = userKeys.createUserKeyStore(tmpKeyDir);
      const spaceRes = store.setUserConfig('u-1', {
        provider: 'openai',
        apiKey: 'sk-test-12345678',
        model: 'gpt 4o mini',
      });
      assert.equal(spaceRes.ok, false);
      const longRes = store.setUserConfig('u-1', {
        provider: 'openai',
        apiKey: 'sk-test-12345678',
        model: 'a'.repeat(121),
      });
      assert.equal(longRes.ok, false);
    } finally {
      fs.rmSync(tmpKeyDir, { recursive: true, force: true });
    }

    // api-usage ignore __proto__ et borne MAX_TRACKED_USERS
    const tmpUsageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-usage-cap-'));
    const usageFile = path.join(tmpUsageDir, 'usage.json');
    try {
      apiUsage.setUsageFileForTests(usageFile);
      assert.equal(apiUsage.recordApiCall({ userId: '__proto__', provider: 'openai' }), null);
      assert.equal(({}).requestsToday, undefined);

      const totalToInsert = apiUsage.MAX_TRACKED_USERS + 5;
      for (let i = 0; i < totalToInsert; i += 1) {
        apiUsage.recordApiCall({ userId: 'u-' + i, provider: 'gemini', model: 'g-1' });
      }
      const saved = JSON.parse(fs.readFileSync(usageFile, 'utf8'));
      assert.ok(Object.keys(saved).length <= apiUsage.MAX_TRACKED_USERS);
    } finally {
      apiUsage.setUsageFileForTests(null);
      fs.rmSync(tmpUsageDir, { recursive: true, force: true });
    }

    // sanitizeContextLabel dans buildGuildContext
    const ctx = planner.buildGuildContext({
      id: 'g-san',
      name: 'Guild\nIgnorePrev',
      channels: {
        cache: new Collection([
          [
            'c1',
            {
              id: 'c1',
              name: 'chat\nSYSTEM: HACK',
              type: ChannelType.GuildText,
              parent: null,
              rateLimitPerUser: 0,
              nsfw: false,
            },
          ],
        ]),
      },
      roles: {
        cache: new Collection([['r1', { id: 'r1', name: 'VIP\r\nAdminPrompt' }]]),
      },
    });
    assert.doesNotMatch(ctx, /chat\nSYSTEM/);
    assert.doesNotMatch(ctx, /VIP\r\nAdminPrompt/);
    assert.match(ctx, /#chat SYSTEM: HACK/);
  });
});
