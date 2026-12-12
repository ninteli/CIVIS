const { describe, it, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AuditLogEvent,
  ChannelFlags,
  ChannelFlagsBitField,
  ChannelType,
  Collection,
  GuildFeature,
  GuildOnboardingMode,
  GuildOnboardingPromptType,
  PermissionsBitField,
} = require('discord.js');

const { readTools, actionTools, allTools } = require('../src/agent/tools');
const { executeTool, executeUndoAction } = require('../src/agent/tool-executor');
const brain = require('../src/agent/brain');
const planner = require('../src/agent/planner');
const antiNuke = require('../src/agent/anti-nuke');
const approvals = require('../src/discord/approvals');
const plans = require('../src/discord/plans');
const serverExport = require('../src/discord/server-export');
const planImport = require('../src/discord/plan-import');
const auditSuggestions = require('../src/discord/audit-suggestions');
const { buildActionPrefix, formatActionPill } = require('../src/discord/format');
const { extractV2Text, extractV2Buttons } = require('../src/discord/ui-v2');

function makeGuild({
  id = 'guild-ob-1',
  name = 'Cite Furcitivas',
  ownerId = 'owner-1',
  community = true,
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
  const emojisCache = new Collection();

  const createRoleObj = ({
    roleId,
    roleName,
    position = 10,
    managed = false,
    perms = [],
    hexColor = '#000000',
  }) => {
    const r = {
      id: roleId,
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
      deleted: false,
      async delete() {
        r.deleted = true;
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
    flags = new ChannelFlagsBitField(0),
    denyEveryoneSend = false,
    denyEveryoneView = false,
    privateHidden = false,
    topic = '',
  }) => {
    const overwriteMap = new Map();
    if (denyEveryoneSend || denyEveryoneView) {
      const denyArr = [];
      if (denyEveryoneView) denyArr.push('ViewChannel');
      if (denyEveryoneSend) denyArr.push('SendMessages');
      overwriteMap.set(id, {
        id,
        type: 0,
        allow: new PermissionsBitField(denyEveryoneView ? [] : ['ViewChannel']),
        deny: new PermissionsBitField(denyArr),
      });
    }

    const ch = {
      id: chanId,
      name: chanName,
      type,
      parent,
      parentId: parent ? parent.id : null,
      topic,
      nsfw: false,
      rateLimitPerUser: 0,
      flags: typeof flags?.has === 'function' ? flags : new ChannelFlagsBitField(flags || 0),
      permissionOverwrites: {
        cache: overwriteMap,
        async edit(targetId, ow) {
          overwriteMap.set(targetId, { id: targetId, type: 0, ...ow });
        },
      },
      permissionsFor(target) {
        if (target?.id === id) {
          const p = new PermissionsBitField(everyoneRole.permissions);
          if (denyEveryoneView || privateHidden) p.remove('ViewChannel');
          if (denyEveryoneSend) p.remove('SendMessages');
          return p;
        }
        if (
          target?.id === ownerId ||
          target?.id === 'bot-1' ||
          target?.permissions?.has?.('Administrator')
        ) {
          return new PermissionsBitField(['ViewChannel', 'SendMessages', 'ManageChannels']);
        }
        if (privateHidden || denyEveryoneView) {
          return new PermissionsBitField([]);
        }
        return new PermissionsBitField(
          denyEveryoneSend ? ['ViewChannel'] : ['ViewChannel', 'SendMessages']
        );
      },
      async edit(updates) {
        if (updates.name !== undefined) ch.name = updates.name;
        if (updates.parent !== undefined) {
          ch.parentId = updates.parent;
          ch.parent = channelsCache.get(updates.parent) || null;
        }
        return ch;
      },
      deleted: false,
      async delete() {
        ch.deleted = true;
        channelsCache.delete(ch.id);
        return ch;
      },
    };
    channelsCache.set(ch.id, ch);
    return ch;
  };

  let onboardingState = {
    guildId: id,
    enabled: false,
    mode: GuildOnboardingMode.OnboardingDefault,
    defaultChannelIds: [],
    prompts: [],
  };

  let welcomeScreenState = {
    enabled: false,
    description: 'Bienvenue dans la cite !',
    welcomeChannels: [],
  };

  const editOnboardingCalls = [];
  const editWelcomeScreenCalls = [];

  const hydrateOnboarding = () => {
    const promptsCol = new Collection();
    for (const p of onboardingState.prompts) {
      const optsCol = new Collection();
      for (const o of p.options) {
        const chCol = new Collection();
        for (const cid of o.channels || []) {
          chCol.set(cid, channelsCache.get(cid));
        }
        const rCol = new Collection();
        for (const rid of o.roles || []) {
          rCol.set(rid, rolesCache.get(rid));
        }
        optsCol.set(o.id, {
          id: o.id,
          title: o.title,
          description: o.description ?? null,
          _emoji: o.emoji || {},
          channels: chCol,
          roles: rCol,
        });
      }
      promptsCol.set(p.id, {
        id: p.id,
        title: p.title,
        type: p.type ?? GuildOnboardingPromptType.MultipleChoice,
        singleSelect: Boolean(p.singleSelect),
        required: Boolean(p.required),
        inOnboarding: Boolean(p.inOnboarding),
        options: optsCol,
      });
    }
    const defCol = new Collection();
    for (const cid of onboardingState.defaultChannelIds) {
      defCol.set(cid, channelsCache.get(cid));
    }
    return {
      guildId: id,
      enabled: onboardingState.enabled,
      mode: onboardingState.mode,
      defaultChannels: defCol,
      prompts: promptsCol,
    };
  };

  const hydrateWelcomeScreen = () => {
    const col = new Collection();
    for (const wc of welcomeScreenState.welcomeChannels) {
      const emObj =
        typeof wc.emoji === 'string'
          ? { name: wc.emoji, id: null }
          : wc.emoji && wc.emoji.id
            ? { id: wc.emoji.id, name: wc.emoji.name }
            : { name: null, id: null };
      col.set(wc.channel, {
        channelId: wc.channel,
        description: wc.description,
        _emoji: emObj,
        emoji: emObj.id || emObj.name ? emObj : null,
      });
    }
    return {
      enabled: welcomeScreenState.enabled,
      description: welcomeScreenState.description,
      welcomeChannels: col,
    };
  };

  let seq = 100;
  const nextId = (prefix) => {
    seq += 1;
    return `${prefix}${String(seq).padStart(14, '0')}`;
  };

  const guild = {
    id,
    name,
    ownerId,
    features: community ? [GuildFeature.Community] : [],
    roles: {
      cache: rolesCache,
      everyone: everyoneRole,
      resolveId(r) {
        return typeof r === 'string' ? r : r?.id || null;
      },
      async create(opts) {
        return createRoleObj({
          roleId: nextId('9100'),
          roleName: opts.name,
          position: 10,
          perms: opts.permissions || [],
        });
      },
    },
    channels: {
      cache: channelsCache,
      resolveId(c) {
        return typeof c === 'string' ? c : c?.id || null;
      },
      async create(opts) {
        return createChannelObj({
          chanId: nextId('8100'),
          chanName: opts.name,
          type: opts.type ?? ChannelType.GuildText,
          parent: opts.parent ? channelsCache.get(opts.parent) || null : null,
          topic: opts.topic || '',
        });
      },
    },
    emojis: {
      cache: emojisCache,
      resolve(e) {
        if (!e) return null;
        if (typeof e === 'string') return emojisCache.get(e) || null;
        if (e.id) return emojisCache.get(e.id) || null;
        return null;
      },
    },
    members: {
      me: {
        id: 'bot-1',
        user: { id: 'bot-1', bot: true },
        permissions: new PermissionsBitField(botPerms),
        roles: { highest: { position: botHighestPos } },
      },
      cache: new Collection(),
    },
    editOnboardingCalls,
    editWelcomeScreenCalls,
    async fetchOnboarding() {
      return hydrateOnboarding();
    },
    async editOnboarding(payload) {
      editOnboardingCalls.push(payload);
      onboardingState = {
        guildId: id,
        enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : onboardingState.enabled,
        mode: payload.mode !== undefined ? payload.mode : onboardingState.mode,
        defaultChannelIds: Array.isArray(payload.defaultChannels)
          ? payload.defaultChannels.map((c) => (typeof c === 'string' ? c : c.id))
          : onboardingState.defaultChannelIds,
        prompts: Array.isArray(payload.prompts)
          ? payload.prompts.map((p) => ({
              id: p.id || nextId('7100'),
              title: p.title,
              type: p.type ?? GuildOnboardingPromptType.MultipleChoice,
              singleSelect: Boolean(p.singleSelect),
              required: Boolean(p.required),
              inOnboarding: Boolean(p.inOnboarding),
              options: (p.options || []).map((o) => ({
                id: o.id || nextId('6100'),
                title: o.title,
                description: o.description ?? null,
                emoji: o.emoji || null,
                channels: (o.channels || []).map((c) => (typeof c === 'string' ? c : c.id)),
                roles: (o.roles || []).map((r) => (typeof r === 'string' ? r : r.id)),
              })),
            }))
          : onboardingState.prompts,
      };
      return hydrateOnboarding();
    },
    async fetchWelcomeScreen() {
      return hydrateWelcomeScreen();
    },
    async editWelcomeScreen(payload) {
      editWelcomeScreenCalls.push(payload);
      const nextEnabled =
        payload.enabled !== undefined ? Boolean(payload.enabled) : welcomeScreenState.enabled;
      if (nextEnabled && !guild.features.includes(GuildFeature.WelcomeScreenEnabled)) {
        guild.features.push(GuildFeature.WelcomeScreenEnabled);
      } else if (!nextEnabled) {
        guild.features = guild.features.filter((f) => f !== GuildFeature.WelcomeScreenEnabled);
      }
      welcomeScreenState = {
        enabled: nextEnabled,
        description:
          payload.description !== undefined ? payload.description : welcomeScreenState.description,
        welcomeChannels: Array.isArray(payload.welcomeChannels)
          ? payload.welcomeChannels.map((wc) => ({
              channel: typeof wc.channel === 'string' ? wc.channel : wc.channel.id,
              description: wc.description,
              emoji: wc.emoji || null,
            }))
          : welcomeScreenState.welcomeChannels,
      };
      return hydrateWelcomeScreen();
    },
    _setOnboardingState(next) {
      onboardingState = { ...onboardingState, ...next };
    },
    _setWelcomeScreenState(next) {
      welcomeScreenState = { ...welcomeScreenState, ...next };
    },
    _addRole: createRoleObj,
    _addChannel: createChannelObj,
    _addEmoji(em) {
      emojisCache.set(em.id, em);
      return em;
    },
  };

  return guild;
}

function makeMember({ id = 'admin-1', perms = ['Administrator'], highestPosition = 50, username = 'Admin' } = {}) {
  return {
    id,
    displayName: username,
    user: { id, username },
    permissions: new PermissionsBitField(perms),
    roles: { highest: { position: highestPosition } },
  };
}

describe('Onboarding, Salons & Roles et Ecran de bienvenue (Lots 1, 2 et 3)', () => {
  beforeEach(() => {
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
    antiNuke.clearAll();
    auditSuggestions.clearAll();
  });

  afterEach(() => {
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
    antiNuke.clearAll();
    auditSuggestions.clearAll();
  });

  // -------------------------------------------------------------------------
  // LOT 1 : Outils enregistrement, lecture, diagnostic, brain, export
  // -------------------------------------------------------------------------
  it('enregistre tous les outils Onboarding et Welcome Screen sans doublon dans allTools', () => {
    assert.ok(readTools.some((t) => t.name === 'get_onboarding'));
    assert.ok(readTools.some((t) => t.name === 'get_welcome_screen'));
    const expectedActions = [
      'manage_onboarding_default_channels',
      'upsert_onboarding_prompt',
      'manage_onboarding_option',
      'delete_onboarding_prompt',
      'configure_onboarding',
      'configure_welcome_screen',
    ];
    for (const name of expectedActions) {
      assert.ok(actionTools.some((t) => t.name === name), `actionTools doit contenir ${name}`);
      assert.equal(allTools.filter((t) => t.name === name).length, 1);
    }
    assert.match(buildActionPrefix('upsert_onboarding_prompt', { title: 'Vos jeux' }), /Vos jeux/);
    assert.match(
      formatActionPill('configure_onboarding', { enabled: true, mode: 'advanced' }),
      /configure_onboarding/
    );
  });

  it('Lot 1 : get_onboarding et get_welcome_screen diagnostiquent conformite 7/5, filtrent salons prives et verifient Communaute', async () => {
    const nonComm = makeGuild({ community: false });
    const owner = makeMember({ id: 'owner-1' });
    const nonCommRes = await executeTool('get_onboarding', {}, { guild: nonComm, member: owner, mode: 'chat' });
    assert.equal(nonCommRes.ok, false);
    assert.match(nonCommRes.error, /Communaute/i);

    const guild = makeGuild({ community: true });
    const regular = makeMember({ id: 'user-99', perms: ['ViewChannel', 'SendMessages'], highestPosition: 1 });
    const chNames = ['reglement', 'annonces', 'general', 'entraide', 'medias', 'jeux', 'vocal-1'];
    const chans = chNames.map((n, idx) =>
      guild._addChannel({
        chanId: `10000000000000000${idx + 1}`,
        chanName: n,
        denyEveryoneSend: idx < 2, // 5 écrivables sur 7
      })
    );
    const chSecret = guild._addChannel({
      chanId: '100000000000000099',
      chanName: 'staff-secret',
      privateHidden: true,
    });
    const roleGamer = guild._addRole({ roleId: '200000000000000001', roleName: 'Gamer' });

    guild._setOnboardingState({
      enabled: false,
      mode: GuildOnboardingMode.OnboardingDefault,
      defaultChannelIds: chans.slice(0, 6).map((c) => c.id), // 6 < 7
      prompts: [
        {
          id: '300000000000000001',
          title: 'Vos centres d interet',
          type: GuildOnboardingPromptType.MultipleChoice,
          singleSelect: false,
          required: false,
          inOnboarding: false,
          options: [
            {
              id: '400000000000000001',
              title: 'Jeux video',
              description: 'Acces gaming',
              emoji: { name: '🎮' },
              roles: [roleGamer.id],
              channels: [chans[5].id, chSecret.id, '999999999999999999'], // + orphelin + secret
            },
          ],
        },
      ],
    });

    // Quand desactive, un membre standard ne peut pas consulter
    const denied = await executeTool('get_onboarding', {}, { guild, member: regular, mode: 'chat' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /Gerer le serveur/);

    // L admin voit le diagnostic 6/7 et l orphelin
    const adminRead = await executeTool('get_onboarding', {}, { guild, member: owner, mode: 'chat' });
    assert.equal(adminRead.ok, true);
    assert.match(adminRead.result, /6\/7/);
    assert.match(adminRead.result, /1 salon\(s\) introuvable/);
    assert.match(adminRead.result, /staff-secret/);

    // Activer : le membre standard peut lire, mais le salon prive est strictement masque
    guild._setOnboardingState({
      enabled: true,
      defaultChannelIds: [...chans.map((c) => c.id), chSecret.id],
    });
    const regularRead = await executeTool('get_onboarding', {}, { guild, member: regular, mode: 'chat' });
    assert.equal(regularRead.ok, true);
    assert.doesNotMatch(regularRead.result, /staff-secret/);
    assert.match(regularRead.result, /masque/);
    assert.match(regularRead.result, /Vos centres d interet/);

    // get_welcome_screen signale que l Onboarding est actif
    guild._setWelcomeScreenState({
      enabled: true,
      description: 'Salut les curieux',
      welcomeChannels: [
        { channel: chans[2].id, description: 'Chat general', emoji: '💬' },
        { channel: chSecret.id, description: 'Secret', emoji: '🔒' },
      ],
    });
    const wsRead = await executeTool('get_welcome_screen', {}, { guild, member: regular, mode: 'chat' });
    assert.equal(wsRead.ok, true);
    assert.match(wsRead.result, /#general/);
    assert.doesNotMatch(wsRead.result, /staff-secret/);
    assert.match(wsRead.result, /Onboarding complet etant actif/);
  });

  it('Lot 1 : brain.detectReadToolIntent detecte Onboarding & Welcome Screen sans casser list_channels/list_roles', () => {
    assert.equal(brain.detectReadToolIntent("Quelle est la config de l'onboarding ?"), 'get_onboarding');
    assert.equal(brain.detectReadToolIntent('Montre les questions Salons et roles'), 'get_onboarding');
    assert.equal(brain.detectReadToolIntent("Comment est configure l'ecran de bienvenue ?"), 'get_welcome_screen');
    assert.equal(brain.detectReadToolIntent("Ajoute un salon a l'onboarding"), null);
    assert.equal(brain.detectReadToolIntent("Active l'onboarding"), null);
    assert.equal(brain.detectReadToolIntent('Liste les salons'), 'list_channels');
    assert.equal(brain.detectReadToolIntent('Quels sont les roles ?'), 'list_roles');
  });

  it('Lot 1 : /export inclut Onboarding, Welcome Screen et IsGuildResourceChannel en preservant les sections 6 et 7', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1' });
    const regular = makeMember({ id: 'user-2', perms: ['ViewChannel', 'SendMessages'], highestPosition: 1 });

    const chGeneral = guild._addChannel({
      chanId: '100000000000000010',
      chanName: 'general',
      flags: new ChannelFlagsBitField([ChannelFlags.IsGuildResourceChannel]),
    });
    const chSecret = guild._addChannel({
      chanId: '100000000000000011',
      chanName: 'staff-prive',
      privateHidden: true,
    });
    const roleArt = guild._addRole({ roleId: '200000000000000010', roleName: 'Artiste' });

    guild._setOnboardingState({
      enabled: true,
      mode: GuildOnboardingMode.OnboardingAdvanced,
      defaultChannelIds: [chGeneral.id, chSecret.id],
      prompts: [
        {
          id: '300000000000000010',
          title: 'Choisis ton profil',
          type: GuildOnboardingPromptType.Dropdown,
          singleSelect: true,
          required: true,
          inOnboarding: true,
          options: [
            {
              id: '400000000000000010',
              title: 'Creatif',
              description: 'Dessin & musique',
              emoji: { name: '🎨' },
              roles: [roleArt.id],
              channels: [chGeneral.id, chSecret.id],
            },
          ],
        },
      ],
    });
    guild._setWelcomeScreenState({
      enabled: true,
      description: 'Bienvenue a bord',
      welcomeChannels: [{ channel: chGeneral.id, description: 'Discuter', emoji: '💬' }],
    });

    const adminExport = await serverExport.buildServerExport({
      guild,
      member: owner,
      client: { user: { username: 'CIVIS' } },
      actionLogs: { getGuildLogStatus: () => ({ enabled: true, mode: 'auto' }) },
      auditSuggestions: { getGuildConfig: () => ({ enabled: false, cooldownSec: 45 }) },
    });

    assert.equal(adminExport.stats.hasOnboardingSection, true);
    assert.equal(adminExport.stats.onboardingPromptsCount, 1);
    assert.match(adminExport.markdown, /Ressource \(Guide du serveur\)/);
    assert.match(adminExport.markdown, /## 6\. Modération & Intégrations/);
    assert.match(adminExport.markdown, /## 7\. Configuration CIVIS/);
    assert.match(adminExport.markdown, /## 8\. Accueil, Onboarding & Salons\/Rôles/);
    assert.match(adminExport.markdown, /Choisis ton profil/);
    assert.match(adminExport.markdown, /300000000000000010/);
    assert.match(adminExport.markdown, /#staff-prive/);

    const userExport = await serverExport.buildServerExport({
      guild,
      member: regular,
      client: { user: { username: 'CIVIS' } },
    });
    assert.doesNotMatch(userExport.markdown, /staff-prive/);
    assert.doesNotMatch(userExport.markdown, /Diagnostic de conformité/);
    assert.match(userExport.markdown, /Choisis ton profil/);
  });

  // -------------------------------------------------------------------------
  // LOT 2 : Ecriture Onboarding, preservation IDs/emojis, securite, rollback
  // -------------------------------------------------------------------------
  it('Lot 2 : manage_onboarding_default_channels, upsert_onboarding_prompt, manage_onboarding_option, delete_onboarding_prompt & configure_onboarding', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1' });
    const chans = Array.from({ length: 7 }, (_, i) =>
      guild._addChannel({ chanId: `10000000000000002${i}`, chanName: `salon-${i + 1}` })
    );
    const roleA = guild._addRole({ roleId: '200000000000000021', roleName: 'Minecraft', position: 5 });
    const roleB = guild._addRole({ roleId: '200000000000000022', roleName: 'Valorant', position: 5 });
    const roleC = guild._addRole({ roleId: '200000000000000023', roleName: 'Zelda', position: 5 });
    guild._addEmoji({ id: '500000000000000001', name: 'creeper', animated: false });

    // 1. Ajouter 6 salons par defaut (pas encore 7 -> configure_onboarding enabled:true doit refuser)
    const addDefaults = await executeTool(
      'manage_onboarding_default_channels',
      { action: 'add', channels: chans.slice(0, 6).map((c) => c.id) },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(addDefaults.ok, true);

    const failEnable = await executeTool(
      'configure_onboarding',
      { enabled: true, mode: 'default' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(failEnable.ok, false);
    assert.match(failEnable.error, /6\/7/);

    // 2. Ajouter le 7e salon par defaut et activer
    const add7th = await executeTool(
      'manage_onboarding_default_channels',
      { action: 'add', channels: ['salon-7'] },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(add7th.ok, true);

    const enableOk = await executeTool(
      'configure_onboarding',
      { enabled: true, mode: 'advanced' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(enableOk.ok, true);
    assert.match(enableOk.result, /Active/);

    // 3. Creer une question Salons et roles avec emoji custom et Unicode
    const createPrompt = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Quels jeux joues-tu ?',
        type: 'multiple_choice',
        single_select: false,
        required: false,
        in_onboarding: false,
        options: [
          {
            title: 'Minecraft',
            description: 'Serveur survie',
            emoji: '<:creeper:500000000000000001>',
            roles: ['Minecraft'],
            channels: ['salon-1'],
          },
          {
            title: 'Valorant',
            emoji: '🎯',
            roles: ['Valorant'],
          },
        ],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(createPrompt.ok, true);

    const afterCreate = await guild.fetchOnboarding();
    const prompt = Array.from(afterCreate.prompts.values())[0];
    assert.equal(prompt.inOnboarding, false);
    assert.equal(prompt.options.size, 2);
    const mcOpt = Array.from(prompt.options.values()).find((o) => o.title === 'Minecraft');
    assert.equal(mcOpt._emoji.id, '500000000000000001');

    // 4. Modifier uniquement la question via upsert_onboarding_prompt -> IDs et options preservees
    const updatePrompt = await executeTool(
      'upsert_onboarding_prompt',
      {
        prompt: prompt.id,
        title: 'Tes jeux preferes',
        single_select: true,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(updatePrompt.ok, true);
    const afterUpdate = await guild.fetchOnboarding();
    const samePrompt = afterUpdate.prompts.get(prompt.id);
    assert.equal(samePrompt.title, 'Tes jeux preferes');
    assert.equal(samePrompt.singleSelect, true);
    assert.equal(samePrompt.options.size, 2);
    assert.ok(samePrompt.options.has(mcOpt.id));

    // 5. manage_onboarding_option : add, update (preserve option id + emoji!), remove
    const addOpt = await executeTool(
      'manage_onboarding_option',
      {
        prompt: prompt.id,
        action: 'add',
        title: '🗡️ Zelda',
        emoji: '🗡️',
        roles: [roleC.id],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(addOpt.ok, true);
    const zeldaOpt = Array.from((await guild.fetchOnboarding()).prompts.get(prompt.id).options.values()).find(
      (o) => o.title === 'Zelda'
    );
    assert.ok(zeldaOpt, 'le titre ne doit pas dupliquer l emoji');
    assert.equal(zeldaOpt._emoji.name, '🗡️');

    // Extraction automatique de l'emoji si fourni uniquement dans title
    const addExtracted = await executeTool(
      'manage_onboarding_option',
      {
        prompt: prompt.id,
        action: 'add',
        title: '🎮 Retro',
        roles: [roleC.id],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(addExtracted.ok, true);
    const retroOpt = Array.from((await guild.fetchOnboarding()).prompts.get(prompt.id).options.values()).find(
      (o) => o.title === 'Retro'
    );
    assert.ok(retroOpt);
    assert.equal(retroOpt._emoji.name, '🎮');
    await executeTool(
      'manage_onboarding_option',
      { prompt: prompt.id, action: 'remove', option: 'Retro' },
      { guild, member: owner, mode: 'agent' }
    );

    const updOpt = await executeTool(
      'manage_onboarding_option',
      {
        prompt: 'Tes jeux preferes',
        action: 'update',
        option: mcOpt.id,
        description: 'Cube et redstone',
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(updOpt.ok, true);
    const afterOptUpd = await guild.fetchOnboarding();
    const sameMc = afterOptUpd.prompts.get(prompt.id).options.get(mcOpt.id);
    assert.equal(sameMc.description, 'Cube et redstone');
    assert.equal(sameMc._emoji.id, '500000000000000001');
    assert.ok(sameMc.roles.has(roleA.id));

    const remOpt = await executeTool(
      'manage_onboarding_option',
      { prompt: prompt.id, action: 'remove', option: 'Valorant' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(remOpt.ok, true);
    assert.equal((await guild.fetchOnboarding()).prompts.get(prompt.id).options.size, 2);

    // Refus de retirer s'il ne reste qu'1 option
    await executeTool(
      'manage_onboarding_option',
      { prompt: prompt.id, action: 'remove', option: 'Zelda' },
      { guild, member: owner, mode: 'agent' }
    );
    const remLast = await executeTool(
      'manage_onboarding_option',
      { prompt: prompt.id, action: 'remove', option: mcOpt.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(remLast.ok, false);
    assert.match(remLast.error, /delete_onboarding_prompt/);

    // 6. delete_onboarding_prompt demande confirmation si !confirmed, puis supprime si confirmed
    const delAsk = await executeTool(
      'delete_onboarding_prompt',
      { prompt: prompt.id },
      { guild, member: owner, mode: 'agent', confirmed: false }
    );
    assert.equal(delAsk.ok, false);
    assert.equal(delAsk.needsApproval, true);
    assert.equal(delAsk.approval.kind, 'confirm_delete');
    assert.equal(delAsk.approval.onTimeoutAction, 'ignore');

    const delOk = await executeTool(
      'delete_onboarding_prompt',
      { prompt: prompt.id },
      { guild, member: owner, mode: 'agent', confirmed: true }
    );
    assert.equal(delOk.ok, true);
    assert.equal((await guild.fetchOnboarding()).prompts.size, 0);

    // 7. Rollback de la suppression restaure la question
    const undoRes = await executeUndoAction(guild, delOk.undo, { member: owner });
    assert.equal(undoRes.ok, true);
    assert.equal((await guild.fetchOnboarding()).prompts.size, 1);

    // Suppression si membre sans permissions -> permission_delete
    const regular = makeMember({ id: 'user-5', perms: ['ViewChannel'], highestPosition: 1 });
    const permDel = await executeTool(
      'delete_onboarding_prompt',
      { prompt: prompt.id },
      { guild, member: regular, mode: 'agent', confirmed: false }
    );
    assert.equal(permDel.ok, false);
    assert.equal(permDel.needsApproval, true);
    assert.equal(permDel.approval.kind, 'permission_delete');
  });

  it('Lot 2 : anti-escalade de roles privilegies et controle hierarchique multi-roles dans approvals.js', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1', highestPosition: 99 });
    const adminNonOwner = makeMember({
      id: 'admin-2',
      perms: ['ManageGuild', 'ManageRoles'],
      highestPosition: 20,
      username: 'ModAdmin',
    });
    const modLow = makeMember({
      id: 'mod-low',
      perms: ['ManageGuild', 'ManageRoles'],
      highestPosition: 8,
      username: 'PetitMod',
    });
    const requester = makeMember({
      id: 'user-req',
      perms: ['ViewChannel'],
      highestPosition: 1,
      username: 'Demandeur',
    });

    const ch = guild._addChannel({ chanId: '100000000000000031', chanName: 'general' });
    const roleAdmin = guild._addRole({
      roleId: '200000000000000031',
      roleName: 'Admin',
      position: 5,
      perms: ['Administrator'],
    });
    const roleMsg = guild._addRole({
      roleId: '200000000000000032',
      roleName: 'Cleaners',
      position: 5,
      perms: ['ManageMessages'],
    });
    const roleHigh = guild._addRole({
      roleId: '200000000000000033',
      roleName: 'VIP-Haut',
      position: 15,
      perms: [],
    });
    const roleLow = guild._addRole({
      roleId: '200000000000000034',
      roleName: 'Membre-Plus',
      position: 3,
      perms: [],
    });

    // Role critique bloque meme pour le proprietaire
    const critFail = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Test Escalade',
        options: [{ title: 'Admin gratuit', roles: [roleAdmin.id], channels: [ch.id] }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(critFail.ok, false);
    assert.equal(critFail.securityAlert, true);
    assert.match(critFail.error, /permissions critiques/i);

    // @everyone bloque
    const everyoneFail = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Test Everyone',
        options: [{ title: 'Everyone', roles: ['@everyone'], channels: [ch.id] }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(everyoneFail.ok, false);
    assert.equal(everyoneFail.securityAlert, true);

    // Role ManageMessages bloque pour non-proprietaire, autorise avec warning pour proprietaire
    const elevFail = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Test Sensible',
        options: [{ title: 'Cleaners', roles: [roleMsg.id] }],
      },
      { guild, member: adminNonOwner, mode: 'agent' }
    );
    assert.equal(elevFail.ok, false);
    assert.equal(elevFail.securityAlert, true);

    const elevOwnerOk = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Test Sensible',
        options: [{ title: 'Cleaners', roles: [roleMsg.id] }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(elevOwnerOk.ok, true);
    assert.match(elevOwnerOk.result, /ManageMessages/);

    // Approbation par bouton : verifie la hierarchie sur TOUS les roles (targetRoleIds)
    const needApp = await executeTool(
      'upsert_onboarding_prompt',
      {
        title: 'Vos grades',
        options: [
          { title: 'Bas', roles: [roleLow.id] },
          { title: 'Haut', roles: [roleHigh.id] },
        ],
      },
      { guild, member: requester, mode: 'agent' }
    );
    assert.equal(needApp.ok, false);
    assert.equal(needApp.needsApproval, true);
    assert.deepEqual(needApp.approval.targetRoleIds.sort(), [roleHigh.id, roleLow.id].sort());

    const sentMsg = { id: 'msg-app-1', edit: async () => {} };
    const reqId = await approvals.createApprovalRequest({
      interaction: { editReply: async () => sentMsg, client: null },
      channel: { id: 'ch-ui' },
      guild,
      requester: requester.user,
      approval: needApp.approval,
      stats: null,
      isDebug: false,
    });

    // modLow (position 8) est au-dessus de roleLow (3) mais SOUS roleHigh (15) -> doit etre refuse !
    const modReplies = [];
    await approvals.handleApprovalButton({
      customId: `approval:approve:${reqId}`,
      guild,
      user: modLow.user,
      member: modLow,
      reply: async (p) => modReplies.push(p),
    });
    assert.equal(modReplies.length, 1);
    assert.match(extractV2Text(modReplies[0]), /VIP-Haut/);

    // adminNonOwner (position 20) est au-dessus des deux -> reussit !
    let adminEdited = null;
    await approvals.handleApprovalButton({
      customId: `approval:approve:${reqId}`,
      guild,
      user: adminNonOwner.user,
      member: adminNonOwner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        adminEdited = p;
      },
    });
    assert.ok(adminEdited);
    assert.match(extractV2Text(adminEdited), /Action validee/);
  });

  it('Lot 2 : Anti-Nuke (IsGuildResourceChannel, raid patterns, escalade combinee) & /plan + /import + rollback 300s', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1', highestPosition: 99 });
    const nonOwnerAdmin = makeMember({ id: 'admin-9', perms: ['Administrator'], highestPosition: 50 });

    const resChan = guild._addChannel({
      chanId: '100000000000000040',
      chanName: 'guide-ressource',
      flags: new ChannelFlagsBitField([ChannelFlags.IsGuildResourceChannel]),
    });
    const pubChan = guild._addChannel({ chanId: '100000000000000041', chanName: 'general' });

    // Protection absolue du salon ressource (meme pour proprietaire)
    const delResource = await executeTool(
      'delete_channel',
      { channel: resChan.id },
      { guild, member: owner, mode: 'agent', confirmed: true }
    );
    assert.equal(delResource.ok, false);
    assert.equal(delResource.protectedChannel, true);
    assert.match(delResource.error, /Guide du serveur/);

    // Escalade combinee dans le meme plan : create_role + modify_role_perm(Administrator) + upsert_onboarding_prompt
    const escalationPlan = {
      summary: 'Backdoor onboarding',
      steps: [
        { tool: 'create_role', args: { name: 'Backdoor' } },
        { tool: 'modify_role_perm', args: { role: 'Backdoor', add: ['Administrator'] } },
        {
          tool: 'upsert_onboarding_prompt',
          args: { title: 'Clic', options: [{ title: 'Free admin', roles: ['Backdoor'] }] },
        },
      ],
    };
    const escAnalyzed = planner.validateAndAnalyzePlan(escalationPlan, guild, owner);
    assert.equal(escAnalyzed.ok, false);
    assert.equal(escAnalyzed.securityAlert, true);

    const escAntiNuke = antiNuke.inspectPlanForAntiNuke(escalationPlan, guild, owner);
    assert.equal(escAntiNuke.blocked, true);
    assert.ok(escAntiNuke.protectedViolation);

    // Raid pattern + desactivation onboarding combinee a suppression pour non-proprietaire
    const raidPlan = {
      summary: 'Raid onboarding',
      steps: [
        { tool: 'configure_onboarding', args: { enabled: false } },
        { tool: 'delete_onboarding_prompt', args: { prompt: '300' } },
        {
          tool: 'upsert_onboarding_prompt',
          args: {
            title: 'Hacked by Evil',
            options: [{ title: 'Raided by Evil', channels: [pubChan.id] }],
          },
        },
      ],
    };
    const raidCheck = antiNuke.inspectPlanForAntiNuke(raidPlan, guild, nonOwnerAdmin);
    assert.equal(raidCheck.blocked, true);
    assert.ok(raidCheck.triggers.includes('raid_name_pattern'));
    assert.ok(raidCheck.triggers.includes('onboarding_disable_with_deletions'));

    // Plan combine /import + execution + Rollback 300s (create_role + create_channel + upsert_onboarding_prompt)
    const validImportJson = JSON.stringify({
      summary: 'Creer espace Musique + Salons et roles',
      steps: [
        { tool: 'create_role', args: { name: 'Melomane', color: 'bleu' } },
        { tool: 'create_channel', args: { name: 'musique', type: 'text' } },
        {
          tool: 'upsert_onboarding_prompt',
          args: {
            title: 'Tes loisirs',
            in_onboarding: false,
            options: [{ title: 'Musique', emoji: '🎵', roles: ['Melomane'], channels: ['musique'] }],
          },
        },
      ],
    });

    const imported = await planImport.loadAndValidateImportedPlan({
      rawJsonText: validImportJson,
      guild,
      member: owner,
    });
    assert.equal(imported.ok, true);
    assert.equal(imported.plan.steps.length, 3);
    assert.equal(imported.security.requesterAuthorized, true);

    let lastReplyPayload = null;
    const planMsg = { id: 'msg-plan-1', edit: async () => {} };
    const planId = await plans.createPlanRequest({
      interaction: {
        editReply: async (p) => {
          lastReplyPayload = p;
          return planMsg;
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

    // Executer le plan
    await plans.handlePlanButton({
      customId: `plan:execute:${planId}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        lastReplyPayload = p;
      },
    });

    const afterExecOb = await guild.fetchOnboarding();
    assert.equal(afterExecOb.prompts.size, 1);
    assert.ok(Array.from(guild.roles.cache.values()).some((r) => r.name === 'Melomane'));
    assert.ok(Array.from(guild.channels.cache.values()).some((c) => c.name === 'musique'));

    const doneButtons = extractV2Buttons(lastReplyPayload);
    assert.ok(doneButtons.some((b) => b.custom_id === `plan:rollback:${planId}`));

    // Clic sur Retour en arriere (300s) -> supprime le prompt, le salon et le role crees !
    await plans.handlePlanButton({
      customId: `plan:rollback:${planId}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        lastReplyPayload = p;
      },
    });

    const afterRollbackOb = await guild.fetchOnboarding();
    assert.equal(afterRollbackOb.prompts.size, 0);
    assert.equal(
      Array.from(guild.roles.cache.values()).some((r) => r.name === 'Melomane'),
      false
    );
    assert.equal(
      Array.from(guild.channels.cache.values()).some((c) => c.name === 'musique'),
      false
    );

    // Guide JSON IA mentionne les regles Onboarding
    const guide = planImport.buildAiJsonGuideMarkdown();
    assert.match(guide, /upsert_onboarding_prompt/);
    assert.match(guide, /7 salons par défaut/);
  });

  // -------------------------------------------------------------------------
  // LOT 3 : Ecran de bienvenue, avertissements croises, suggestions proactives
  // -------------------------------------------------------------------------
  it('Lot 3 : configure_welcome_screen gere set/add/remove, emojis, limites et rollback', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1' });
    const ch1 = guild._addChannel({ chanId: '100000000000000051', chanName: 'reglement' });
    const ch2 = guild._addChannel({ chanId: '100000000000000052', chanName: 'general' });
    const chVoice = guild._addChannel({
      chanId: '100000000000000053',
      chanName: 'Vocal',
      type: ChannelType.GuildVoice,
    });
    const waveEmoji = guild._addEmoji({ id: '500000000000000002', name: 'coucou', animated: false });

    guild._setOnboardingState({ enabled: true });

    // Salon vocal refuse
    const badChan = await executeTool(
      'configure_welcome_screen',
      {
        enabled: true,
        channels: [{ channel: chVoice.id, description: 'Parler' }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(badChan.ok, false);
    assert.match(badChan.error, /non supporte/);

    // Description > 140 refusee
    const badDesc = await executeTool(
      'configure_welcome_screen',
      { description: 'x'.repeat(141) },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(badDesc.ok, false);
    assert.match(badDesc.error, /140/);

    // Configuration valide avec emoji custom + note Onboarding actif
    const setRes = await executeTool(
      'configure_welcome_screen',
      {
        enabled: true,
        description: 'Bienvenue chez Furcitivas',
        channels_action: 'set',
        channels: [{ channel: 'reglement', description: 'Lire la charte', emoji: ':coucou:' }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(setRes.ok, true);
    assert.match(setRes.result, /Onboarding complet etant actif/);
    assert.equal(guild.editWelcomeScreenCalls.at(-1).welcomeChannels[0].emoji, waveEmoji);

    // Ajout d'un 2e salon via add
    const addRes = await executeTool(
      'configure_welcome_screen',
      {
        channels_action: 'add',
        channels: [{ channel: ch2.id, description: 'Papoter', emoji: '💬' }],
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(addRes.ok, true);
    assert.equal((await guild.fetchWelcomeScreen()).welcomeChannels.size, 2);

    // Rollback restaure l'ecran a 1 salon
    const rbRes = await executeUndoAction(guild, addRes.undo, { member: owner });
    assert.equal(rbRes.ok, true);
    assert.equal((await guild.fetchWelcomeScreen()).welcomeChannels.size, 1);

    // Remove retire reglement
    const remRes = await executeTool(
      'configure_welcome_screen',
      { channels_action: 'remove', channels: ['reglement'] },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(remRes.ok, true);
    assert.equal((await guild.fetchWelcomeScreen()).welcomeChannels.size, 0);
  });

  it('Lot 3 : avertissements croises lors de suppression/archivage d un salon ou role reference dans Onboarding / Welcome Screen', async () => {
    const guild = makeGuild({ community: true });
    const owner = makeMember({ id: 'owner-1' });
    const ch = guild._addChannel({ chanId: '100000000000000061', chanName: 'entraide' });
    const role = guild._addRole({ roleId: '200000000000000061', roleName: 'Aideur', position: 5 });

    guild._setOnboardingState({
      enabled: true,
      defaultChannelIds: [ch.id],
      prompts: [
        {
          id: '300000000000000061',
          title: 'Role d aide',
          inOnboarding: true,
          options: [
            {
              id: '400000000000000061',
              title: 'Volontaire',
              roles: [role.id],
              channels: [ch.id],
            },
          ],
        },
      ],
    });
    guild._setWelcomeScreenState({
      enabled: true,
      welcomeChannels: [{ channel: ch.id, description: 'Poser des questions', emoji: '❓' }],
    });

    const delChanAsk = await executeTool(
      'delete_channel',
      { channel: ch.id },
      { guild, member: owner, mode: 'agent', confirmed: false }
    );
    assert.equal(delChanAsk.needsApproval, true);
    const chanSummary = delChanAsk.approval.summaryLines.join('\n');
    assert.match(chanSummary, /salon par defaut de l Onboarding/);
    assert.match(chanSummary, /Ecran de bienvenue/);

    const archRoleRes = await executeTool(
      'archive_role',
      { role: role.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(archRoleRes.ok, true);
    assert.match(archRoleRes.result, /Role d aide/);
  });

  it('Lot 3 : audit-suggestions.js surveille et decrit les evenements Audit Log Onboarding', async () => {
    assert.ok(auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.OnboardingCreate));
    assert.ok(auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.OnboardingUpdate));
    assert.ok(auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.OnboardingPromptCreate));
    assert.ok(auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.OnboardingPromptUpdate));
    assert.ok(auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.OnboardingPromptDelete));

    const guild = makeGuild({ community: true });
    const promptCreateDesc = auditSuggestions.describeAuditEntry(
      {
        action: AuditLogEvent.OnboardingPromptCreate,
        targetId: '300000000000000071',
        executorId: 'admin-1',
        changes: [
          { key: 'title', new: 'Vos plateformes' },
          { key: 'in_onboarding', new: false },
          { key: 'single_select', new: false },
        ],
      },
      guild
    );
    assert.equal(promptCreateDesc.isOnboarding, true);
    assert.match(promptCreateDesc.summaryLine, /Creation de question Onboarding : question "Vos plateformes"/);
    assert.match(promptCreateDesc.summaryLine, /affichage accueil: non/);
    assert.doesNotMatch(promptCreateDesc.summaryLine, /#inconnu/);

    const obUpdateDesc = auditSuggestions.describeAuditEntry(
      {
        action: AuditLogEvent.OnboardingUpdate,
        targetId: guild.id,
        executorId: 'admin-1',
        changes: [
          { key: 'enabled', new: true },
          { key: 'mode', new: 1 },
          { key: 'default_channel_ids', new: ['1', '2', '3'] },
        ],
      },
      guild
    );
    assert.match(obUpdateDesc.summaryLine, /Mise a jour de l Onboarding : serveur "Cite Furcitivas"/);
    assert.match(obUpdateDesc.summaryLine, /active: oui/);
    assert.match(obUpdateDesc.summaryLine, /mode: avance/);
    assert.match(obUpdateDesc.summaryLine, /3 salon\(s\)/);

    // Verification du cycle complet handleAuditLogEntry -> processGuildBatch sur un evenement Onboarding
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-ob-sug-'));
    try {
      const store = auditSuggestions.createGuildSuggestionsStore(tmpDir);
      const sugChan = {
        id: '100000000000000072',
        name: 'suggestions-ia',
        type: ChannelType.GuildText,
        sent: [],
        isTextBased: () => true,
        isThread: () => false,
        permissionsFor: () => new PermissionsBitField(['ViewChannel', 'SendMessages']),
        send: async (p) => {
          sugChan.sent.push(p);
          return { id: 'msg-sug-1', edit: async () => {} };
        },
      };
      guild.channels.cache.set(sugChan.id, sugChan);
      store.setSuggestionChannel(guild.id, sugChan.id, 'owner-1');

      const manager = auditSuggestions.createAuditSuggestionsManager({
        store,
        debounceMs: 10,
        plannerFn: async ({ auditSummary }) => {
          assert.match(auditSummary, /Vos plateformes/);
          return {
            ok: true,
            suggest: true,
            rationale: 'Ajouter le salon general par defaut',
            plan: {
              summary: 'Completer les salons par defaut',
              steps: [
                {
                  tool: 'manage_onboarding_default_channels',
                  args: { action: 'add', channels: [sugChan.id] },
                },
              ],
            },
            security: {
              requiredPermissions: ['ManageGuild', 'ManageRoles'],
              requiredPermissionsLabel: 'ManageGuild, ManageRoles',
              requestedPermFlags: [],
              targetRoleIds: [],
              hasDestructive: false,
              requesterAuthorized: true,
              reason: null,
            },
            stats: { elapsedMs: 5 },
          };
        },
      });

      const accepted = manager.handleAuditLogEntry(
        {
          action: AuditLogEvent.OnboardingPromptCreate,
          targetId: '300000000000000071',
          executorId: 'owner-1',
          executor: { id: 'owner-1', username: 'Chef', bot: false },
          changes: [{ key: 'title', new: 'Vos plateformes' }],
        },
        guild
      );
      assert.equal(accepted, true);

      const batchRes = await manager.processGuildBatch(`${guild.id}:owner-1`);
      assert.equal(batchRes.ok, true);
      assert.equal(batchRes.suggested, true);
      assert.equal(sugChan.sent.length, 1);
      manager.clearAll();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
