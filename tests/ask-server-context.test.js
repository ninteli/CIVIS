const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  ChannelType,
  PermissionsBitField,
  PermissionFlagsBits,
  OverwriteType,
  InteractionContextType,
} = require('discord.js');

const serverExport = require('../src/discord/server-export');
const brain = require('../src/agent/brain');
const llm = require('../src/agent/llm');
const memory = require('../src/agent/memory');
const rateLimit = require('../src/agent/rate-limit');
const userKeys = require('../src/agent/user-keys');
const { handleInteraction } = require('../src/discord/commands');
const { extractV2Text, V2_EPHEMERAL_FLAGS } = require('../src/discord/ui-v2');

function makeCollection(items) {
  const map = new Map();
  for (const item of items) {
    map.set(item.id ?? item.user?.id, item);
  }
  return map;
}

function makeMember({ id, username, perms = [], roleIds = [] }) {
  return {
    id,
    displayName: username,
    user: { id, username },
    permissions: new PermissionsBitField(perms),
    roles: {
      cache: new Map(roleIds.map((rId) => [rId, { id: rId }])),
    },
  };
}

function createAskContextTestFixture() {
  const guildId = 'guild-ask-ctx-1';

  const roleEveryone = {
    id: guildId,
    name: '@everyone',
    position: 0,
    hexColor: '#000000',
    hoist: false,
    mentionable: false,
    managed: false,
    permissions: new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
    ]),
    members: new Map(),
  };

  const roleMod = {
    id: 'role-mod',
    name: 'Moderateur',
    position: 2,
    hexColor: '#3498db',
    hoist: true,
    mentionable: true,
    managed: false,
    permissions: new PermissionsBitField([
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.ManageMessages,
    ]),
    members: new Map([['mod-1', {}]]),
  };

  const roleAdmin = {
    id: 'role-admin',
    name: 'Administrateur',
    position: 4,
    hexColor: '#e74c3c',
    hoist: true,
    mentionable: false,
    managed: false,
    permissions: new PermissionsBitField([PermissionFlagsBits.Administrator]),
    members: new Map([['admin-1', {}]]),
  };

  const adminMember = makeMember({
    id: 'admin-1',
    username: 'Chef',
    perms: [PermissionFlagsBits.Administrator],
    roleIds: [guildId, 'role-admin'],
  });

  const modMember = makeMember({
    id: 'mod-1',
    username: 'Modo',
    perms: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.ManageMessages,
    ],
    roleIds: [guildId, 'role-mod'],
  });

  const stdMember = makeMember({
    id: 'std-1',
    username: 'Membre',
    perms: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages],
    roleIds: [guildId],
  });

  const botMember = makeMember({
    id: 'bot-1',
    username: 'CIVIS',
    perms: [PermissionFlagsBits.Administrator],
  });

  const makePermsFor = ({ allowEveryone, allowMod = false }) => (target) => {
    if (!target) return new PermissionsBitField([]);
    if (target.id === roleEveryone.id) {
      return new PermissionsBitField(allowEveryone ? [PermissionFlagsBits.ViewChannel] : []);
    }
    if (target.id === adminMember.id || target.id === botMember.id) {
      return new PermissionsBitField([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
      ]);
    }
    if (target.id === modMember.id) {
      return new PermissionsBitField(
        allowEveryone || allowMod
          ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages]
          : []
      );
    }
    return new PermissionsBitField(allowEveryone ? [PermissionFlagsBits.ViewChannel] : []);
  };

  const catPublic = {
    id: 'cat-pub',
    name: 'Communaute',
    type: ChannelType.GuildCategory,
    rawPosition: 0,
    permissionOverwrites: { cache: new Map() },
    permissionsFor: makePermsFor({ allowEveryone: true }),
  };

  const catMixed = {
    id: 'cat-mix',
    name: 'Mixte',
    type: ChannelType.GuildCategory,
    rawPosition: 1,
    permissionOverwrites: { cache: new Map() },
    permissionsFor: makePermsFor({ allowEveryone: true }),
  };

  const catPrivate = {
    id: 'cat-priv',
    name: 'Direction',
    type: ChannelType.GuildCategory,
    rawPosition: 2,
    permissionOverwrites: {
      cache: makeCollection([
        {
          id: guildId,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([]),
          deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
        },
      ]),
    },
    permissionsFor: makePermsFor({ allowEveryone: false }),
  };

  const chGeneral = {
    id: 'ch-gen',
    name: 'general',
    type: ChannelType.GuildText,
    parentId: 'cat-pub',
    parent: catPublic,
    rawPosition: 0,
    topic: 'Salon de discussion principal',
    rateLimitPerUser: 5,
    nsfw: false,
    permissionOverwrites: {
      cache: makeCollection([
        {
          id: roleMod.id,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([PermissionFlagsBits.ManageMessages]),
          deny: new PermissionsBitField([]),
        },
      ]),
    },
    permissionsFor: makePermsFor({ allowEveryone: true }),
  };

  const chVoice = {
    id: 'ch-voc',
    name: 'Salon Vocal',
    type: ChannelType.GuildVoice,
    parentId: 'cat-pub',
    parent: catPublic,
    rawPosition: 1,
    bitrate: 64000,
    userLimit: 10,
    permissionOverwrites: { cache: new Map() },
    permissionsFor: makePermsFor({ allowEveryone: true }),
  };

  const chMixedPublic = {
    id: 'ch-mix-pub',
    name: 'entraide',
    type: ChannelType.GuildText,
    parentId: 'cat-mix',
    parent: catMixed,
    rawPosition: 0,
    permissionOverwrites: { cache: new Map() },
    permissionsFor: makePermsFor({ allowEveryone: true }),
  };

  const chMixedSecret = {
    id: 'ch-mix-sec',
    name: 'cat-secret',
    type: ChannelType.GuildText,
    parentId: 'cat-mix',
    parent: catMixed,
    rawPosition: 1,
    permissionOverwrites: {
      cache: makeCollection([
        {
          id: guildId,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([]),
          deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
        },
      ]),
    },
    permissionsFor: makePermsFor({ allowEveryone: false }),
  };

  const chStaffSecret = {
    id: 'ch-staff',
    name: 'staff-secret',
    type: ChannelType.GuildText,
    parentId: 'cat-priv',
    parent: catPrivate,
    rawPosition: 0,
    topic: 'Zone reservee au staff',
    permissionOverwrites: {
      cache: makeCollection([
        {
          id: guildId,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([]),
          deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
        },
        {
          id: roleMod.id,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
          ]),
          deny: new PermissionsBitField([]),
        },
      ]),
    },
    permissionsFor: makePermsFor({ allowEveryone: false, allowMod: true }),
  };

  const chAdminVault = {
    id: 'ch-vault',
    name: 'coffre-admin',
    type: ChannelType.GuildText,
    parentId: 'cat-priv',
    parent: catPrivate,
    rawPosition: 1,
    permissionOverwrites: {
      cache: makeCollection([
        {
          id: guildId,
          type: OverwriteType.Role,
          allow: new PermissionsBitField([]),
          deny: new PermissionsBitField([PermissionFlagsBits.ViewChannel]),
        },
      ]),
    },
    permissionsFor: makePermsFor({ allowEveryone: false }),
  };

  const guild = {
    id: guildId,
    name: 'Serveur Test CIVIS',
    ownerId: adminMember.id,
    createdTimestamp: Date.UTC(2025, 0, 1),
    preferredLocale: 'fr',
    memberCount: 42,
    premiumTier: 0,
    premiumSubscriptionCount: 0,
    verificationLevel: 1,
    explicitContentFilter: 1,
    defaultMessageNotifications: 1,
    mfaLevel: 0,
    features: [],
    roles: {
      everyone: roleEveryone,
      cache: makeCollection([roleEveryone, roleMod, roleAdmin]),
    },
    channels: {
      cache: makeCollection([
        catPublic,
        catMixed,
        catPrivate,
        chGeneral,
        chVoice,
        chMixedPublic,
        chMixedSecret,
        chStaffSecret,
        chAdminVault,
      ]),
    },
    members: {
      me: botMember,
      cache: makeCollection([adminMember, modMember, stdMember, botMember]),
    },
  };

  return {
    guild,
    adminMember,
    modMember,
    stdMember,
    roleEveryone,
    roleMod,
    roleAdmin,
    catMixed,
    catPrivate,
    chGeneral,
    chStaffSecret,
    chAdminVault,
  };
}

const origLlmChat = llm.chat;
const origFetch = globalThis.fetch;
const origGetUserConfig = userKeys.getUserConfig;
const origGetUserStatus = userKeys.getUserStatus;

const usedMemoryKeys = new Set();

afterEach(() => {
  llm.chat = origLlmChat;
  globalThis.fetch = origFetch;
  userKeys.getUserConfig = origGetUserConfig;
  userKeys.getUserStatus = origGetUserStatus;
  rateLimit.clearAll();
  for (const k of usedMemoryKeys) {
    memory.clearHistory(k);
  }
  usedMemoryKeys.clear();
});

describe('Issue #5 — Import de parametres serveur dans /ask', () => {
  it('buildAskServerContext (salons / roles / salons_roles / complet) filtre strictement selon les droits du membre', async () => {
    const f = createAskContextTestFixture();

    const stdSalons = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      scope: serverExport.ASK_SERVER_SCOPES.SALONS,
    });
    assert.equal(stdSalons.ok, true);
    assert.equal(stdSalons.containsPrivateData, false);
    assert.match(stdSalons.text, /#general/);
    assert.match(stdSalons.text, /Salon Vocal/);
    assert.match(stdSalons.text, /#entraide/);
    assert.doesNotMatch(stdSalons.text, /Direction/);
    assert.doesNotMatch(stdSalons.text, /staff-secret/);
    assert.doesNotMatch(stdSalons.text, /coffre-admin/);
    assert.doesNotMatch(stdSalons.text, /cat-secret/);

    const adminSalons = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.adminMember,
      scope: serverExport.ASK_SERVER_SCOPES.SALONS,
    });
    assert.equal(adminSalons.ok, true);
    assert.equal(adminSalons.containsPrivateData, true);
    assert.match(adminSalons.text, /Direction/);
    assert.match(adminSalons.text, /staff-secret/);
    assert.match(adminSalons.text, /coffre-admin/);

    const rolesCtx = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      scope: serverExport.ASK_SERVER_SCOPES.ROLES,
    });
    assert.equal(rolesCtx.ok, true);
    assert.equal(rolesCtx.containsPrivateData, false);
    assert.match(rolesCtx.text, /Administrateur/);
    assert.match(rolesCtx.text, /Moderateur/);
    assert.match(rolesCtx.text, /KickMembers/);

    const salonsRolesCtx = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      scope: serverExport.ASK_SERVER_SCOPES.SALONS_ROLES,
    });
    assert.equal(salonsRolesCtx.ok, true);
    assert.equal(salonsRolesCtx.containsPrivateData, false);
    assert.match(salonsRolesCtx.text, /Salons et catégories visibles/);
    assert.match(salonsRolesCtx.text, /Rôles du serveur/);

    const completStd = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      scope: serverExport.ASK_SERVER_SCOPES.COMPLET,
    });
    assert.equal(completStd.ok, true);
    assert.equal(completStd.containsPrivateData, false);
    assert.doesNotMatch(completStd.text, /Guide pour IA externe/);
    assert.doesNotMatch(completStd.text, /coffre-admin/);

    const completAdmin = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.adminMember,
      scope: serverExport.ASK_SERVER_SCOPES.COMPLET,
    });
    assert.equal(completAdmin.ok, true);
    assert.equal(completAdmin.containsPrivateData, true);
    assert.match(completAdmin.text, /coffre-admin/);
  });

  it('buildAskServerContext (salon / categorie / role / combine) verifie la visibilite et les surcharges', async () => {
    const f = createAskContextTestFixture();

    const denied = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      channel: f.chStaffSecret,
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /permission de voir ce salon/i);

    const modStaff = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.modMember,
      channel: f.chStaffSecret,
    });
    assert.equal(modStaff.ok, true);
    assert.equal(modStaff.containsPrivateData, true);
    assert.match(modStaff.text, /#staff-secret/);
    assert.match(modStaff.text, /Zone reservee au staff/);
    assert.doesNotMatch(modStaff.text, /Catégorie parente.*Direction/);

    const stdMixedCat = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      channel: f.catMixed,
    });
    assert.equal(stdMixedCat.ok, true);
    assert.equal(stdMixedCat.containsPrivateData, false);
    assert.match(stdMixedCat.text, /#entraide/);
    assert.doesNotMatch(stdMixedCat.text, /cat-secret/);

    const adminMixedCat = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.adminMember,
      channel: f.catMixed,
    });
    assert.equal(adminMixedCat.ok, true);
    assert.equal(adminMixedCat.containsPrivateData, true);
    assert.match(adminMixedCat.text, /#entraide/);
    assert.match(adminMixedCat.text, /#cat-secret/);

    const roleAsStd = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      role: f.roleMod,
    });
    assert.equal(roleAsStd.ok, true);
    assert.equal(roleAsStd.containsPrivateData, false);
    assert.match(roleAsStd.text, /#general/);
    assert.doesNotMatch(roleAsStd.text, /staff-secret/);

    const roleAsMod = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.modMember,
      role: f.roleMod,
    });
    assert.equal(roleAsMod.ok, true);
    assert.equal(roleAsMod.containsPrivateData, true);
    assert.match(roleAsMod.text, /#general/);
    assert.match(roleAsMod.text, /#staff-secret/);

    const combined = await serverExport.buildAskServerContext({
      guild: f.guild,
      member: f.stdMember,
      channel: f.chGeneral,
      role: f.roleMod,
    });
    assert.equal(combined.ok, true);
    assert.equal(combined.scopes.includes('channel'), true);
    assert.equal(combined.scopes.includes('role'), true);
    assert.match(combined.text, /#general/);
    assert.match(combined.text, /Détail du rôle : Moderateur/);
  });

  it('brain.processMessage injecte <<<CONTEXTE_SERVEUR>>>, respecte le budget, desactive detectReadToolIntent et protege la memoire publique', async () => {
    const f = createAskContextTestFixture();
    const chId = 'brain-ask-ctx-chan';
    usedMemoryKeys.add(chId);

    const llmCalls = [];
    const resLocal = await brain.processMessage({
      userText: 'Analyse les salons importes',
      channelId: chId,
      authorName: 'Chef',
      authorId: 'u-brain-local',
      guild: f.guild,
      member: f.adminMember,
      mode: 'chat',
      userConfig: null,
      serverContext: {
        label: 'Contexte importé : salons et catégories',
        text: 'A'.repeat(6000),
        containsPrivateData: true,
      },
      chatFn: async (messages, opts) => {
        llmCalls.push({ messages, opts });
        return {
          content: 'Analyse terminee.',
          stats: { elapsedMs: 12, source: 'local', model: 'gemma3:1B' },
        };
      },
    });

    assert.equal(llmCalls.length, 1);
    assert.equal(resLocal.usedTool, null);
    assert.equal(resLocal.containsPrivateData, true);
    const sysPrompt = llmCalls[0].messages[0].content;
    const userPrompt = llmCalls[0].messages[llmCalls[0].messages.length - 1].content;
    assert.match(sysPrompt, /<<<CONTEXTE_SERVEUR>>>/);
    assert.match(userPrompt, /<<<CONTEXTE_SERVEUR: Contexte importé : salons et catégories>>>/);
    assert.match(userPrompt, /tronque a 4500 caracteres sur 6000/);
    assert.match(userPrompt, /<<<FIN_CONTEXTE_SERVEUR>>>/);

    // La memoire publique du salon ne doit contenir ni la requete ni la reponse privees
    assert.equal(memory.getHistory(chId).length, 0);

    // En cle API externe, le budget monte a 24 000 caracteres
    const chExt = 'brain-ask-ctx-ext';
    usedMemoryKeys.add(chExt);
    const extCalls = [];
    await brain.processMessage({
      userText: 'Resume ce contexte',
      channelId: chExt,
      authorName: 'Membre',
      authorId: 'u-brain-ext',
      guild: f.guild,
      member: f.stdMember,
      mode: 'chat',
      userConfig: { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-test-key' },
      serverContext: {
        label: 'Contexte importé : rôles et permissions',
        text: 'B'.repeat(10000),
        containsPrivateData: false,
      },
      chatFn: async (messages, opts) => {
        extCalls.push({ messages, opts });
        return {
          content: 'Resume OK.',
          stats: { elapsedMs: 10, source: 'api', provider: 'openai', model: 'gpt-4o-mini' },
        };
      },
    });
    const extUserPrompt = extCalls[0].messages[extCalls[0].messages.length - 1].content;
    assert.doesNotMatch(extUserPrompt, /tronque a/);
    assert.equal(memory.getHistory(chExt).length, 2);
  });

  it('handleInteraction /ask : bloque salon non autorise avant LLM, bascule admin en ephemere, garde public si non-prive, rejette hors-serveur et combine fichier+role', async () => {
    const f = createAskContextTestFixture();
    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;

    let llmHitCount = 0;
    const capturedPrompts = [];
    llm.chat = async (messages) => {
      llmHitCount += 1;
      capturedPrompts.push(messages);
      return {
        content: 'Recommandation IA sur la configuration.',
        stats: { elapsedMs: 15, source: 'local', model: 'gemma3:1B' },
      };
    };

    // 1. Membre standard tente d'importer #staff-secret -> bloque avant LLM
    let deniedReply = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: f.guild,
      guildId: f.guild.id,
      channel: f.chGeneral,
      channelId: f.chGeneral.id,
      user: { id: f.stdMember.id, username: 'Membre' },
      member: f.stdMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Analyse ce salon' : null),
        getChannel: (k) => (k === 'salon' ? f.chStaffSecret : null),
        getRole: () => null,
        getBoolean: () => false,
        getAttachment: () => null,
      },
      reply: async (p) => {
        deniedReply = p;
      },
    });
    assert.equal(llmHitCount, 0);
    assert.equal(deniedReply.flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(deniedReply), /Accès refusé au salon/);

    // 2. Admin importe #staff-secret sans prive:true -> bascule auto en followUp ephemere + memoire propre
    usedMemoryKeys.add(f.chGeneral.id);
    const adminFollowUps = [];
    const adminEdits = [];
    let adminDeleted = false;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: f.guild,
      guildId: f.guild.id,
      channel: f.chGeneral,
      channelId: f.chGeneral.id,
      user: { id: f.adminMember.id, username: 'Chef' },
      member: f.adminMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Audite ce salon staff' : null),
        getChannel: (k) => (k === 'salon' ? f.chStaffSecret : null),
        getRole: () => null,
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      followUp: async (p) => adminFollowUps.push(p),
      deleteReply: async () => {
        adminDeleted = true;
      },
      editReply: async (p) => adminEdits.push(p),
    });
    assert.equal(llmHitCount, 1);
    assert.equal(adminDeleted, true);
    assert.equal(adminEdits.length, 0);
    assert.equal(adminFollowUps.length, 1);
    assert.equal(adminFollowUps[0].flags, V2_EPHEMERAL_FLAGS);
    const adminText = extractV2Text(adminFollowUps[0]);
    assert.match(adminText, /basculée automatiquement en éphémère/i);
    assert.match(adminText, /Contexte importé : salon #staff-secret/);
    assert.equal(
      memory.getHistory(f.chGeneral.id).some((m) => String(m.content || '').includes('staff-secret')),
      false
    );

    // 3. Membre standard importe serveur='salons_roles' -> reponse publique sans fuite
    const stdEdits = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: f.guild,
      guildId: f.guild.id,
      channel: f.chGeneral,
      channelId: f.chGeneral.id,
      user: { id: f.stdMember.id, username: 'Membre' },
      member: f.stdMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => {
          if (k === 'question') return 'Analyse les salons et roles';
          if (k === 'serveur') return 'salons_roles';
          return null;
        },
        getChannel: () => null,
        getRole: () => null,
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      followUp: async () => {
        assert.fail('Ne doit pas basculer en ephemere sans donnees privees');
      },
      editReply: async (p) => stdEdits.push(p),
    });
    assert.equal(llmHitCount, 2);
    assert.equal(stdEdits.length, 1);
    const stdOut = extractV2Text(stdEdits[0]);
    assert.match(stdOut, /Contexte importé : salons et rôles/);
    const sentPrompt = capturedPrompts[1][capturedPrompts[1].length - 1].content;
    assert.match(sentPrompt, /#general/);
    assert.doesNotMatch(sentPrompt, /staff-secret/);

    // 4. Hors serveur (User App / MP) avec option serveur -> avertissement ephemere
    let userAppReply = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: null,
      context: InteractionContextType.BotDM,
      channel: null,
      channelId: 'dm-1',
      user: { id: f.stdMember.id, username: 'Membre' },
      member: null,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => {
          if (k === 'question') return 'Analyse mon serveur';
          if (k === 'serveur') return 'salons';
          return null;
        },
        getChannel: () => null,
        getRole: () => null,
        getBoolean: () => false,
        getAttachment: () => null,
      },
      reply: async (p) => {
        userAppReply = p;
      },
    });
    assert.equal(llmHitCount, 2);
    assert.equal(userAppReply.flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(userAppReply), /Serveur requis/);
    assert.match(extractV2Text(userAppReply), /fichier/);

    // 5. Combinaison fichier + role
    rateLimit.clearAll();
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/plain' },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('Notes de moderation du serveur'));
          controller.close();
        },
      }),
    });

    const comboEdits = [];
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: f.guild,
      guildId: f.guild.id,
      channel: f.chGeneral,
      channelId: f.chGeneral.id,
      user: { id: f.stdMember.id, username: 'Membre' },
      member: f.stdMember,
      client: { user: { id: 'bot-1' } },
      options: {
        getString: (k) => (k === 'question' ? 'Compare notes et role' : null),
        getChannel: () => null,
        getRole: (k) => (k === 'role' ? f.roleMod : null),
        getBoolean: () => false,
        getAttachment: (k) =>
          k === 'fichier'
            ? {
                name: 'notes.txt',
                size: 32,
                url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt',
              }
            : null,
      },
      deferReply: async () => {},
      editReply: async (p) => comboEdits.push(p),
    });
    assert.equal(llmHitCount, 3);
    assert.equal(comboEdits.length, 1);
    const comboPrompt = capturedPrompts[2][capturedPrompts[2].length - 1].content;
    assert.match(comboPrompt, /<<<FICHIER: notes\.txt>>>/);
    assert.match(comboPrompt, /<<<CONTEXTE_SERVEUR: Contexte importé : rôle Moderateur>>>/);
  });
});
