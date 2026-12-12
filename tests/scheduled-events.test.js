const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  AuditLogEvent,
  ChannelType,
  Collection,
  GatewayIntentBits,
  GuildScheduledEventEntityType,
  GuildScheduledEventPrivacyLevel,
  GuildScheduledEventStatus,
  PermissionsBitField,
} = require('discord.js');

const client = require('../src/discord/client');
const { readTools, actionTools, allTools } = require('../src/agent/tools');
const scheduledEvents = require('../src/agent/scheduled-events');
const { executeTool, executeUndoAction } = require('../src/agent/tool-executor');
const brain = require('../src/agent/brain');
const memory = require('../src/agent/memory');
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
  id = 'guild-ev-1',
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
  const eventsCache = new Collection();
  let nextIdSeq = 3000;

  const createChannelObj = ({
    chanId,
    chanName,
    type = ChannelType.GuildText,
    parent = null,
    privateHidden = false,
  }) => {
    const ch = {
      id: chanId || String(810000000000000000n + BigInt(++nextIdSeq)),
      name: chanName,
      type,
      parent,
      parentId: parent ? parent.id : null,
      topic: '',
      nsfw: false,
      rateLimitPerUser: 0,
      permissionOverwrites: {
        cache: new Collection(),
        edit: async () => ch,
        delete: async () => ch,
      },
      permissionsFor(target) {
        const targetId = target?.id || target?.user?.id;
        if (targetId === 'bot-1') {
          return new PermissionsBitField(botPerms);
        }
        if (privateHidden && targetId !== ownerId) {
          return new PermissionsBitField([]);
        }
        return new PermissionsBitField([
          'ViewChannel',
          'SendMessages',
          'ReadMessageHistory',
          'Connect',
          'Speak',
        ]);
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

  const createCalls = [];
  const editCalls = [];
  const deleteCalls = [];

  const formatEventObj = (evId, opts) => {
    const entityType = opts.entityType;
    const isExternal = entityType === GuildScheduledEventEntityType.External;
    const channelId = isExternal ? null : opts.channel || null;
    const channel = channelId ? channelsCache.get(channelId) || null : null;
    const startDate = opts.scheduledStartTime
      ? new Date(opts.scheduledStartTime)
      : opts.scheduledStartAt
        ? new Date(opts.scheduledStartAt)
        : new Date(Date.now() + 3_600_000);
    const endDate =
      opts.scheduledEndTime !== undefined && opts.scheduledEndTime !== null
        ? new Date(opts.scheduledEndTime)
        : opts.scheduledEndAt !== undefined && opts.scheduledEndAt !== null
          ? new Date(opts.scheduledEndAt)
          : null;

    const ev = {
      id: evId,
      guildId: id,
      name: opts.name,
      description: opts.description ?? null,
      privacyLevel: opts.privacyLevel ?? GuildScheduledEventPrivacyLevel.GuildOnly,
      entityType,
      channelId,
      channel,
      entityMetadata: isExternal
        ? { location: opts.entityMetadata?.location || 'Externe' }
        : null,
      scheduledStartTimestamp: startDate.getTime(),
      scheduledStartAt: startDate,
      scheduledEndTimestamp: endDate ? endDate.getTime() : null,
      scheduledEndAt: endDate,
      status: opts.status ?? GuildScheduledEventStatus.Scheduled,
      userCount: opts.userCount ?? 0,
    };
    return ev;
  };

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
    scheduledEvents: {
      cache: eventsCache,
      async fetch() {
        return eventsCache;
      },
      async create(opts) {
        createCalls.push(opts);
        // Replicate discord.js / Discord API strict validations
        if (opts.entityType === GuildScheduledEventEntityType.External) {
          if (!opts.scheduledEndTime) {
            throw new Error('scheduledEndTime is required for External events');
          }
          if (!opts.entityMetadata?.location) {
            throw new Error('entityMetadata.location is required for External events');
          }
          if (opts.channel) {
            throw new Error('channel must not be provided for External events');
          }
        } else if (!opts.channel || !channelsCache.has(opts.channel)) {
          throw new Error('Valid voice/stage channel is required');
        }
        const evId = String(750000000000000000n + BigInt(++nextIdSeq));
        const ev = formatEventObj(evId, opts);
        eventsCache.set(evId, ev);
        return ev;
      },
      async edit(eventOrId, opts) {
        const evId = typeof eventOrId === 'string' ? eventOrId : eventOrId?.id;
        editCalls.push({ evId, opts });
        const existing = eventsCache.get(evId);
        if (!existing) {
          const err = new Error('Unknown Guild Scheduled Event');
          err.status = 404;
          err.code = 10070;
          throw err;
        }
        const nextEntityType = opts.entityType !== undefined ? opts.entityType : existing.entityType;
        const nextChannel =
          opts.channel !== undefined
            ? opts.channel
            : nextEntityType === GuildScheduledEventEntityType.External
              ? null
              : existing.channelId;
        const nextMeta =
          nextEntityType === GuildScheduledEventEntityType.External
            ? opts.entityMetadata !== undefined
              ? opts.entityMetadata
              : existing.entityMetadata
            : null;
        if (nextEntityType !== GuildScheduledEventEntityType.External && opts.entityMetadata !== undefined) {
          throw new Error('entityMetadata cannot be modified on non-External event');
        }

        const merged = formatEventObj(evId, {
          name: opts.name !== undefined ? opts.name : existing.name,
          description: opts.description !== undefined ? opts.description : existing.description,
          privacyLevel: opts.privacyLevel !== undefined ? opts.privacyLevel : existing.privacyLevel,
          entityType: nextEntityType,
          channel: nextChannel,
          entityMetadata: nextMeta,
          scheduledStartTime:
            opts.scheduledStartTime !== undefined
              ? opts.scheduledStartTime
              : existing.scheduledStartTimestamp,
          scheduledEndTime:
            opts.scheduledEndTime !== undefined
              ? opts.scheduledEndTime
              : existing.scheduledEndTimestamp,
          status: opts.status !== undefined ? opts.status : existing.status,
          userCount: existing.userCount,
        });
        eventsCache.set(evId, merged);
        return merged;
      },
      async delete(eventOrId) {
        const evId = typeof eventOrId === 'string' ? eventOrId : eventOrId?.id;
        deleteCalls.push({ evId });
        if (!eventsCache.has(evId)) {
          const err = new Error('Unknown Guild Scheduled Event');
          err.status = 404;
          err.code = 10070;
          throw err;
        }
        eventsCache.delete(evId);
      },
    },
    _addChannel: createChannelObj,
    _seedEvent(opts) {
      const evId = opts.id || String(750000000000000000n + BigInt(++nextIdSeq));
      const ev = formatEventObj(evId, opts);
      eventsCache.set(evId, ev);
      return ev;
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

describe('Integration complete Evenements planifies Discord', () => {
  beforeEach(() => {
    memory.clearHistory('ch-ev-chat');
    memory.clearHistory('ch-ev-agent');
    antiNuke.clearAll();
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
  });

  afterEach(() => {
    memory.clearHistory('ch-ev-chat');
    memory.clearHistory('ch-ev-agent');
    antiNuke.clearAll();
    approvals.clearAllPending();
    plans.clearAllPendingPlans();
  });

  it('1. enregistre les outils evenements sans doublon et active intent GuildScheduledEvents', () => {
    assert.ok(readTools.some((t) => t.name === 'list_events'));
    assert.equal(allTools.filter((t) => t.name === 'list_events').length, 1);
    const listDef = readTools.find((t) => t.name === 'list_events');
    assert.equal(listDef.requiredPermission, null);

    for (const name of ['create_event', 'modify_event', 'delete_event']) {
      const def = actionTools.find((t) => t.name === name);
      assert.ok(def, `actionTools doit contenir ${name}`);
      assert.equal(def.requiredPermission, 'ManageEvents');
      assert.equal(allTools.filter((t) => t.name === name).length, 1);
    }

    assert.ok(client.options.intents.has(GatewayIntentBits.GuildScheduledEvents));
  });

  it('2. scheduled-events.js : parse les dates FR/ISO/relatives/shorthands, resout lieux et protege salons prives', () => {
    const now = new Date(2026, 10, 29, 17, 0, 0, 0); // Dimanche 29 nov 2026 17:00 local

    // ISO avec fuseau
    const isoUtc = scheduledEvents.parseEventDateTime('2026-12-01T19:00:00Z', { now });
    assert.equal(isoUtc.ok, true);
    assert.equal(isoUtc.iso, '2026-12-01T19:00:00.000Z');

    const isoOff = scheduledEvents.parseEventDateTime('2026-12-01T20:00:00+01:00', { now });
    assert.equal(isoOff.ok, true);
    assert.equal(isoOff.iso, '2026-12-01T19:00:00.000Z');

    // Local ISO
    const isoLocal = scheduledEvents.parseEventDateTime('2026-12-01T20:30', { now });
    assert.equal(isoLocal.ok, true);
    assert.equal(isoLocal.date.getFullYear(), 2026);
    assert.equal(isoLocal.date.getMonth(), 11);
    assert.equal(isoLocal.date.getDate(), 1);
    assert.equal(isoLocal.date.getHours(), 20);
    assert.equal(isoLocal.date.getMinutes(), 30);

    // Unix sec, ms et tag Discord
    const tsSec = Math.floor(new Date('2026-12-05T20:00:00Z').getTime() / 1000);
    assert.equal(scheduledEvents.parseEventDateTime(tsSec, { now }).timestampMs, tsSec * 1000);
    assert.equal(scheduledEvents.parseEventDateTime(tsSec * 1000, { now }).timestampMs, tsSec * 1000);
    assert.equal(scheduledEvents.parseEventDateTime(`<t:${tsSec}:F>`, { now }).timestampMs, tsSec * 1000);

    // Format numerique FR
    const frFull = scheduledEvents.parseEventDateTime('05/12/2026 20:15', { now });
    assert.equal(frFull.ok, true);
    assert.equal(frFull.date.getDate(), 5);
    assert.equal(frFull.date.getMonth(), 11);
    assert.equal(frFull.date.getHours(), 20);
    assert.equal(frFull.date.getMinutes(), 15);

    const frRoll = scheduledEvents.parseEventDateTime('15/01 a 10h', { now });
    assert.equal(frRoll.ok, true);
    assert.equal(frRoll.date.getFullYear(), 2027);
    assert.equal(frRoll.date.getMonth(), 0);
    assert.equal(frRoll.date.getDate(), 15);

    // Format mois en toutes lettres
    const frMonth = scheduledEvents.parseEventDateTime('1er décembre 2026 à 20h00', { now });
    assert.equal(frMonth.ok, true);
    assert.equal(frMonth.date.getFullYear(), 2026);
    assert.equal(frMonth.date.getMonth(), 11);
    assert.equal(frMonth.date.getDate(), 1);
    assert.equal(frMonth.date.getHours(), 20);

    const frMonthRoll = scheduledEvents.parseEventDateTime('15 février 18h30', { now });
    assert.equal(frMonthRoll.ok, true);
    assert.equal(frMonthRoll.date.getFullYear(), 2027);
    assert.equal(frMonthRoll.date.getMonth(), 1);

    // Relatives
    const demain = scheduledEvents.parseEventDateTime('demain 20h', { now });
    assert.equal(demain.ok, true);
    assert.equal(demain.date.getDate(), 30);
    assert.equal(demain.date.getHours(), 20);

    const apresDemain = scheduledEvents.parseEventDateTime('après-demain à 19h30', { now });
    assert.equal(apresDemain.ok, true);
    assert.equal(apresDemain.date.getMonth(), 11);
    assert.equal(apresDemain.date.getDate(), 1);

    const dans2h = scheduledEvents.parseEventDateTime('dans 2 heures', { now });
    assert.equal(dans2h.ok, true);
    assert.equal(dans2h.timestampMs, now.getTime() + 7_200_000);

    const dans1h30 = scheduledEvents.parseEventDateTime('dans 1h30', { now });
    assert.equal(dans1h30.ok, true);
    assert.equal(dans1h30.timestampMs, now.getTime() + 5_400_000);

    const lundiProchain = scheduledEvents.parseEventDateTime('lundi prochain 20:00', { now });
    assert.equal(lundiProchain.ok, true);
    assert.equal(lundiProchain.date.getDate(), 30);

    const dimProchain = scheduledEvents.parseEventDateTime('dimanche prochain 20:00', { now });
    assert.equal(dimProchain.ok, true);
    assert.equal(dimProchain.date.getDate(), 6);

    // Raccourcis de fin ancres sur referenceStart
    const refStart = new Date(2026, 11, 1, 20, 0, 0, 0);
    assert.equal(
      scheduledEvents.parseEventDateTime('+2h', { now, referenceStart: refStart }).timestampMs,
      refStart.getTime() + 7_200_000
    );
    assert.equal(
      scheduledEvents.parseEventDateTime('2h', { now, referenceStart: refStart }).timestampMs,
      refStart.getTime() + 7_200_000
    );
    assert.equal(
      scheduledEvents.parseEventDateTime('1h30', { now, referenceStart: refStart }).timestampMs,
      refStart.getTime() + 5_400_000
    );
    assert.equal(
      scheduledEvents.parseEventDateTime('90 minutes', { now, referenceStart: refStart }).timestampMs,
      refStart.getTime() + 5_400_000
    );
    const end22h = scheduledEvents.parseEventDateTime('22h30', { now, referenceStart: refStart });
    assert.equal(end22h.date.getDate(), 1);
    assert.equal(end22h.date.getHours(), 22);
    assert.equal(end22h.date.getMinutes(), 30);

    const endOvernight = scheduledEvents.parseEventDateTime('01:00', { now, referenceStart: refStart });
    assert.equal(endOvernight.date.getDate(), 2);
    assert.equal(endOvernight.date.getHours(), 1);

    // Rejets calendaires et heures manquantes
    assert.equal(scheduledEvents.parseEventDateTime('2026-02-30T20:00', { now }).ok, false);
    assert.equal(scheduledEvents.parseEventDateTime('30/02/2026 20:00', { now }).ok, false);
    assert.equal(scheduledEvents.parseEventDateTime('2026-12-01', { now }).ok, false);
    assert.equal(scheduledEvents.parseEventDateTime('demain', { now }).ok, false);

    // Types de lieu
    assert.equal(
      scheduledEvents.resolveEventEntityType('externe').type,
      GuildScheduledEventEntityType.External
    );
    assert.equal(
      scheduledEvents.resolveEventEntityType('vocal').type,
      GuildScheduledEventEntityType.Voice
    );
    assert.equal(
      scheduledEvents.resolveEventEntityType('conference').type,
      GuildScheduledEventEntityType.StageInstance
    );
    assert.equal(scheduledEvents.resolveEventEntityType('invalide').ok, false);

    // Resolution des lieux & protection salons prives
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const stdMember = makeMember({ id: 'user-std', perms: ['ViewChannel', 'Connect'] });

    const textChan = guild._addChannel({
      chanId: '810000000000000010',
      chanName: 'general',
      type: ChannelType.GuildText,
    });
    const voiceChan = guild._addChannel({
      chanId: '810000000000000011',
      chanName: 'Vocal General',
      type: ChannelType.GuildVoice,
    });
    const stageChan = guild._addChannel({
      chanId: '810000000000000012',
      chanName: 'Amphi Conference',
      type: ChannelType.GuildStageVoice,
    });
    const secretVoice = guild._addChannel({
      chanId: '810000000000000013',
      chanName: 'Vocal Secret Staff',
      type: ChannelType.GuildVoice,
      privateHidden: true,
    });

    const canView = (ch, m) => ch.permissionsFor(m).has(PermissionsBitField.Flags.ViewChannel);

    const locVoice = scheduledEvents.resolveEventLocationInput({
      guild,
      member: stdMember,
      canMemberViewChannel: canView,
      rawLocation: 'Vocal General',
    });
    assert.equal(locVoice.ok, true);
    assert.equal(locVoice.entityType, GuildScheduledEventEntityType.Voice);
    assert.equal(locVoice.channelId, voiceChan.id);

    const locStage = scheduledEvents.resolveEventLocationInput({
      guild,
      member: stdMember,
      canMemberViewChannel: canView,
      rawLocation: stageChan.id,
    });
    assert.equal(locStage.ok, true);
    assert.equal(locStage.entityType, GuildScheduledEventEntityType.StageInstance);
    assert.equal(locStage.channelId, stageChan.id);

    const locExternal = scheduledEvents.resolveEventLocationInput({
      guild,
      member: stdMember,
      canMemberViewChannel: canView,
      rawLocation: 'Paris - Place Centrale',
    });
    assert.equal(locExternal.ok, true);
    assert.equal(locExternal.entityType, GuildScheduledEventEntityType.External);
    assert.deepEqual(locExternal.entityMetadata, { location: 'Paris - Place Centrale' });

    // Un membre ne voit pas le salon vocal prive : par nom -> External (aucune fuite), par ID -> erreur
    const locHiddenName = scheduledEvents.resolveEventLocationInput({
      guild,
      member: stdMember,
      canMemberViewChannel: canView,
      rawLocation: 'Vocal Secret Staff',
    });
    assert.equal(locHiddenName.entityType, GuildScheduledEventEntityType.External);
    const locHiddenId = scheduledEvents.resolveEventLocationInput({
      guild,
      member: stdMember,
      canMemberViewChannel: canView,
      rawLocation: secretVoice.id,
    });
    assert.equal(locHiddenId.ok, false);

    // Owner voit le salon vocal prive
    const locOwnerSecret = scheduledEvents.resolveEventLocationInput({
      guild,
      member: owner,
      canMemberViewChannel: canView,
      rawLocation: secretVoice.id,
    });
    assert.equal(locOwnerSecret.ok, true);
    assert.equal(locOwnerSecret.channelId, secretVoice.id);

    // Un salon texte explicite par ID est refuse
    const locTextId = scheduledEvents.resolveEventLocationInput({
      guild,
      member: owner,
      canMemberViewChannel: canView,
      rawLocation: textChan.id,
    });
    assert.equal(locTextId.ok, false);

    // Matching & ambiguite d'evenements
    guild._seedEvent({
      id: '750000000000000001',
      name: 'Tournoi Echec',
      entityType: GuildScheduledEventEntityType.External,
      entityMetadata: { location: 'Paris' },
      scheduledEndTime: new Date(now.getTime() + 7_200_000),
    });
    guild._seedEvent({
      id: '750000000000000002',
      name: 'Tournoi Belote',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: voiceChan.id,
    });
    const allEvs = Array.from(guild.scheduledEvents.cache.values());
    assert.equal(scheduledEvents.findGuildEvent(allEvs, 'Tournoi').ambiguous, true);
    assert.equal(scheduledEvents.findGuildEvent(allEvs, 'Tournoi Echec').found.id, '750000000000000001');
    assert.equal(scheduledEvents.findGuildEvent(allEvs, '750000000000000002').found.name, 'Tournoi Belote');
  });

  it('3. list_events & brain.js : filtre les evenements prives et route lecture vs mutation', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const stdMember = makeMember({ id: 'user-std', perms: ['ViewChannel'] });

    const pubVoice = guild._addChannel({
      chanId: '810000000000000020',
      chanName: 'Vocal Public',
      type: ChannelType.GuildVoice,
    });
    const secretVoice = guild._addChannel({
      chanId: '810000000000000021',
      chanName: 'Vocal Staff Secret',
      type: ChannelType.GuildVoice,
      privateHidden: true,
    });

    const startFuture = new Date(Date.now() + 86_400_000);
    const endFuture = new Date(Date.now() + 90_000_000);

    guild._seedEvent({
      id: '750000000000000010',
      name: 'Soiree Jeux',
      description: 'Tournoi amical',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: pubVoice.id,
      scheduledStartTime: startFuture,
      scheduledEndTime: endFuture,
      userCount: 12,
    });
    guild._seedEvent({
      id: '750000000000000011',
      name: 'Briefing Confidentiel',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: secretVoice.id,
      scheduledStartTime: startFuture,
    });

    // Membre standard ne voit pas Briefing Confidentiel
    const listStd = await executeTool('list_events', {}, { guild, member: stdMember, mode: 'chat' });
    assert.equal(listStd.ok, true);
    assert.match(listStd.result, /Soiree Jeux/);
    assert.doesNotMatch(listStd.result, /Briefing Confidentiel/);

    // Owner voit les deux
    const listOwner = await executeTool('list_events', {}, { guild, member: owner, mode: 'chat' });
    assert.equal(listOwner.ok, true);
    assert.match(listOwner.result, /Soiree Jeux/);
    assert.match(listOwner.result, /Briefing Confidentiel/);

    // Detection d'intention de lecture vs mutation
    assert.equal(brain.detectReadToolIntent('Quels sont les événements planifiés ?'), 'list_events');
    assert.equal(brain.detectReadToolIntent('liste les events'), 'list_events');
    assert.equal(brain.detectReadToolIntent('evenements ?'), 'list_events');
    assert.equal(brain.detectReadToolIntent('planifie un evenement demain a 20h'), null);
    assert.equal(brain.detectReadToolIntent('cree un evenement Tournoi'), null);
    assert.equal(brain.detectReadToolIntent('supprime l evenement Soiree Jeux'), null);

    // Prompts systeme
    assert.match(brain.buildSystemPrompt('chat'), /list_events/);
    const agentPrompt = brain.buildSystemPrompt('agent');
    assert.match(agentPrompt, /create_event/);
    assert.match(agentPrompt, /modify_event/);
    assert.match(agentPrompt, /delete_event/);
    assert.match(agentPrompt, /Date et heure actuelles/);

    // Execution via brain.processMessage en mode chat + agent
    const chatRes = await brain.processMessage({
      userText: 'Quels sont les evenements planifies ?',
      channelId: 'ch-ev-chat',
      authorName: 'User',
      authorId: 'user-std',
      guild,
      member: stdMember,
      mode: 'chat',
      chatFn: async (msgs) => {
        const last = msgs[msgs.length - 1]?.content || '';
        if (last.includes('[Resultat de l outil list_events]')) {
          return { content: 'Il y a Soiree Jeux.', stats: { elapsedMs: 5 } };
        }
        return { content: 'Je regarde.', stats: { elapsedMs: 5 } };
      },
    });
    assert.equal(chatRes.usedTool, 'list_events');

    const startIso = new Date(Date.now() + 172_800_000).toISOString();
    const endIso = new Date(Date.now() + 180_000_000).toISOString();
    const agentRes = await brain.processMessage({
      userText: 'Cree un evenement Gala a Paris',
      channelId: 'ch-ev-agent',
      authorName: 'Owner',
      authorId: 'owner-1',
      guild,
      member: owner,
      mode: 'agent',
      chatFn: async () => ({
        content: JSON.stringify({
          tool: 'create_event',
          args: {
            title: 'Gala',
            location: 'Paris',
            description: 'Soiree de gala',
            start_time: startIso,
            end_time: endIso,
          },
        }),
        stats: { elapsedMs: 5 },
      }),
    });
    assert.equal(agentRes.usedTool, 'create_event');
    assert.equal(agentRes.actionOk, true);
    assert.ok(
      Array.from(guild.scheduledEvents.cache.values()).some((e) => e.name === 'Gala')
    );
  });

  it('4. create_event : cree externe/vocal/conference, valide dates/fins, gere approbation et undo', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const unauthMember = makeMember({ id: 'user-no-perm', perms: ['ViewChannel'] });

    const voiceChan = guild._addChannel({
      chanId: '810000000000000030',
      chanName: 'Amphi Vocal',
      type: ChannelType.GuildVoice,
    });
    const stageChan = guild._addChannel({
      chanId: '810000000000000031',
      chanName: 'Grande Scene',
      type: ChannelType.GuildStageVoice,
    });

    const startFuture = new Date(Date.now() + 86_400_000).toISOString();
    const endFuture = new Date(Date.now() + 93_600_000).toISOString();

    // Externe valide
    const extRes = await executeTool(
      'create_event',
      {
        title: 'Hackathon Furcitivas',
        location: 'Lyon - Campus',
        description: '48h de code',
        start_time: startFuture,
        end_time: endFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(extRes.ok, true);
    assert.ok(extRes.createdEventId);
    const createdExt = guild.scheduledEvents.cache.get(extRes.createdEventId);
    assert.equal(createdExt.entityType, GuildScheduledEventEntityType.External);
    assert.equal(createdExt.entityMetadata.location, 'Lyon - Campus');
    assert.equal(createdExt.description, '48h de code');
    assert.equal(createdExt.privacyLevel, GuildScheduledEventPrivacyLevel.GuildOnly);

    // Undo supprime l'evenement cree
    const undoCreate = await executeUndoAction(guild, extRes.undo, { member: owner });
    assert.equal(undoCreate.ok, true);
    assert.equal(guild.scheduledEvents.cache.has(extRes.createdEventId), false);

    // Externe sans end_time -> refuse
    const missingEndRes = await executeTool(
      'create_event',
      {
        title: 'Salon Externe Sans Fin',
        location: 'Place Bellecour',
        start_time: startFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(missingEndRes.ok, false);
    assert.match(missingEndRes.error, /end_time/);

    // Debut dans le passe -> refuse
    const pastRes = await executeTool(
      'create_event',
      {
        title: 'Passe',
        location: 'Paris',
        start_time: new Date(Date.now() - 60_000).toISOString(),
        end_time: endFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(pastRes.ok, false);
    assert.match(pastRes.error, /futur/);

    // Fin <= debut -> refuse
    const badEndRes = await executeTool(
      'create_event',
      {
        title: 'Incoherent',
        location: 'Paris',
        start_time: endFuture,
        end_time: startFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(badEndRes.ok, false);
    assert.match(badEndRes.error, /posterieure/);

    // Vocal sans end_time -> OK
    const voiceRes = await executeTool(
      'create_event',
      {
        title: 'Table Ronde',
        location: 'Amphi Vocal',
        start_time: startFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(voiceRes.ok, true);
    const createdVoice = guild.scheduledEvents.cache.get(voiceRes.createdEventId);
    assert.equal(createdVoice.entityType, GuildScheduledEventEntityType.Voice);
    assert.equal(createdVoice.channelId, voiceChan.id);
    assert.equal(createdVoice.scheduledEndTimestamp, null);

    // Conference sans end_time -> OK
    const stageRes = await executeTool(
      'create_event',
      {
        title: 'Keynote',
        location: stageChan.id,
        start_time: startFuture,
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(stageRes.ok, true);
    const createdStage = guild.scheduledEvents.cache.get(stageRes.createdEventId);
    assert.equal(createdStage.entityType, GuildScheduledEventEntityType.StageInstance);
    assert.equal(createdStage.channelId, stageChan.id);

    // Delegation d'approbation si membre sans ManageEvents
    const unauthRes = await executeTool(
      'create_event',
      {
        title: 'Demande Membre',
        location: 'Paris',
        start_time: startFuture,
        end_time: endFuture,
      },
      { guild, member: unauthMember, mode: 'agent' }
    );
    assert.equal(unauthRes.ok, false);
    assert.equal(unauthRes.needsApproval, true);
    assert.equal(unauthRes.approval.requiredPermission, 'ManageEvents');
  });

  it('5. modify_event : modifie titre/description/lieu/dates, bascule Vocal<->Externe, protege Active/Completed et undo', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const unauthMember = makeMember({ id: 'user-no-perm', perms: ['ViewChannel'] });

    const voiceChan = guild._addChannel({
      chanId: '810000000000000040',
      chanName: 'Salon Vocal',
      type: ChannelType.GuildVoice,
    });

    const start1 = new Date(Date.now() + 86_400_000);
    const end1 = new Date(Date.now() + 93_600_000);
    const ev = guild._seedEvent({
      id: '750000000000000040',
      name: 'Reunion Initiale',
      description: 'Ancienne description',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: voiceChan.id,
      scheduledStartTime: start1,
      scheduledEndTime: end1,
    });

    // Modifier titre + effacer description + changer horaire
    const start2 = new Date(Date.now() + 172_800_000);
    const mod1 = await executeTool(
      'modify_event',
      {
        event: ev.id,
        title: 'Reunion Renommee',
        description: '',
        start_time: start2.toISOString(),
        end_time: '+3h',
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(mod1.ok, true);
    let updated = guild.scheduledEvents.cache.get(ev.id);
    assert.equal(updated.name, 'Reunion Renommee');
    assert.equal(updated.description, null);
    assert.equal(updated.scheduledStartTimestamp, start2.getTime());
    assert.equal(updated.scheduledEndTimestamp, start2.getTime() + 3 * 3_600_000);

    // Basculer Vocal -> Externe (channel: null, entityMetadata: { location })
    const modToExt = await executeTool(
      'modify_event',
      {
        event: ev.id,
        location: 'Salle B - Paris',
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(modToExt.ok, true);
    updated = guild.scheduledEvents.cache.get(ev.id);
    assert.equal(updated.entityType, GuildScheduledEventEntityType.External);
    assert.equal(updated.channelId, null);
    assert.deepEqual(updated.entityMetadata, { location: 'Salle B - Paris' });

    // Basculer Externe -> Vocal (ne doit pas envoyer entityMetadata)
    const modToVoice = await executeTool(
      'modify_event',
      {
        event: ev.id,
        location: 'Salon Vocal',
      },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(modToVoice.ok, true);
    updated = guild.scheduledEvents.cache.get(ev.id);
    assert.equal(updated.entityType, GuildScheduledEventEntityType.Voice);
    assert.equal(updated.channelId, voiceChan.id);
    assert.equal(updated.entityMetadata, null);

    // Undo restaure l'etat precedent (Externe)
    const undoRes = await executeUndoAction(guild, modToVoice.undo, { member: owner });
    assert.equal(undoRes.ok, true);
    updated = guild.scheduledEvents.cache.get(ev.id);
    assert.equal(updated.entityType, GuildScheduledEventEntityType.External);
    assert.deepEqual(updated.entityMetadata, { location: 'Salle B - Paris' });

    // Refus sur evenement Active (start_time ou changement entityType)
    const activeEv = guild._seedEvent({
      id: '750000000000000041',
      name: 'Live En Cours',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: voiceChan.id,
      status: GuildScheduledEventStatus.Active,
      scheduledStartTime: new Date(Date.now() - 600_000),
    });
    const activeStartFail = await executeTool(
      'modify_event',
      { event: activeEv.id, start_time: start2.toISOString() },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(activeStartFail.ok, false);
    assert.match(activeStartFail.error, /deja en cours/);

    // Refus sur Completed / Canceled
    const doneEv = guild._seedEvent({
      id: '750000000000000042',
      name: 'Archive Passe',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: voiceChan.id,
      status: GuildScheduledEventStatus.Completed,
    });
    const doneFail = await executeTool(
      'modify_event',
      { event: doneEv.id, title: 'Nouveau' },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(doneFail.ok, false);
    assert.match(doneFail.error, /termine ou annule/);

    // Delegation d'approbation pour non autorise
    const unauthMod = await executeTool(
      'modify_event',
      { event: ev.id, title: 'Titre Membre' },
      { guild, member: unauthMember, mode: 'agent' }
    );
    assert.equal(unauthMod.ok, false);
    assert.equal(unauthMod.needsApproval, true);
    assert.equal(unauthMod.approval.requiredPermission, 'ManageEvents');
  });

  it('6. delete_event & approvals.js : permission_delete, confirmation, timeout expire sans supprimer, et recreate_event undo', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const unauthMember = makeMember({ id: 'user-no-perm', perms: ['ViewChannel'] });
    const ch = guild._addChannel({ chanId: '810000000000000050', chanName: 'general' });

    const startFuture = new Date(Date.now() + 86_400_000);
    const endFuture = new Date(Date.now() + 90_000_000);
    const ev = guild._seedEvent({
      id: '750000000000000050',
      name: 'Tournoi A Supprimer',
      description: 'Description tournoi',
      entityType: GuildScheduledEventEntityType.External,
      entityMetadata: { location: 'Marseille' },
      scheduledStartTime: startFuture,
      scheduledEndTime: endFuture,
    });

    // Non autorise -> permission_delete
    const unauthDel = await executeTool(
      'delete_event',
      { event: ev.id },
      { guild, member: unauthMember, mode: 'agent', confirmed: false }
    );
    assert.equal(unauthDel.ok, false);
    assert.equal(unauthDel.needsApproval, true);
    assert.equal(unauthDel.approval.kind, 'permission_delete');
    assert.equal(unauthDel.approval.requiredPermission, 'ManageEvents');

    // Autorise non confirme -> confirm_delete 30s avec onTimeoutAction: 'ignore'
    const authDel = await executeTool(
      'delete_event',
      { event: ev.id },
      { guild, member: owner, mode: 'agent', confirmed: false }
    );
    assert.equal(authDel.ok, false);
    assert.equal(authDel.needsApproval, true);
    assert.equal(authDel.approval.kind, 'confirm_delete');
    assert.equal(authDel.approval.onTimeoutAction, 'ignore');

    // Simulation expiration courte via approvals.createApprovalRequest -> l'evenement N'EST PAS supprime
    let timeoutPayload = null;
    await approvals.createApprovalRequest({
      interaction: {
        editReply: async (p) => {
          timeoutPayload = p;
          return {
            id: 'msg-app-1',
            edit: async (p2) => {
              timeoutPayload = p2;
            },
          };
        },
        client: null,
      },
      channel: ch,
      guild,
      requester: owner.user,
      approval: authDel.approval,
      timeoutMs: 25,
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(guild.scheduledEvents.cache.has(ev.id), true);
    assert.match(extractV2Text(timeoutPayload), /expiree/i);

    // Flux bouton Annuler
    const reqCancel = await approvals.createApprovalRequest({
      interaction: {
        editReply: async () => ({ id: 'msg-app-2', edit: async () => {} }),
        client: null,
      },
      channel: ch,
      guild,
      requester: owner.user,
      approval: authDel.approval,
    });
    let cancelUpdatePayload = null;
    await approvals.handleApprovalButton({
      customId: `approval:reject:${reqCancel}`,
      guild,
      user: owner.user,
      member: owner,
      update: async (p) => {
        cancelUpdatePayload = p;
      },
    });
    assert.equal(guild.scheduledEvents.cache.has(ev.id), true);
    assert.match(extractV2Text(cancelUpdatePayload), /annulee/i);

    // Flux bouton Confirmer -> supprime l'evenement
    const reqConfirm = await approvals.createApprovalRequest({
      interaction: {
        editReply: async () => ({ id: 'msg-app-3', edit: async () => {} }),
        client: null,
      },
      channel: ch,
      guild,
      requester: owner.user,
      approval: authDel.approval,
    });
    let confirmPayload = null;
    await approvals.handleApprovalButton({
      customId: `approval:approve:${reqConfirm}`,
      guild,
      user: owner.user,
      member: owner,
      deferUpdate: async () => {},
      editReply: async (p) => {
        confirmPayload = p;
      },
    });
    assert.equal(guild.scheduledEvents.cache.has(ev.id), false);
    assert.match(extractV2Text(confirmPayload), /supprime avec succes/i);

    // Confirmation directe + recreate_event undo
    const ev2 = guild._seedEvent({
      id: '750000000000000051',
      name: 'Evenement Undo',
      entityType: GuildScheduledEventEntityType.External,
      entityMetadata: { location: 'Nice' },
      scheduledStartTime: startFuture,
      scheduledEndTime: endFuture,
    });
    const directDel = await executeTool(
      'delete_event',
      { event: ev2.id },
      { guild, member: owner, mode: 'agent', confirmed: true }
    );
    assert.equal(directDel.ok, true);
    assert.equal(guild.scheduledEvents.cache.has(ev2.id), false);

    const undoRec = await executeUndoAction(guild, directDel.undo, { member: owner });
    assert.equal(undoRec.ok, true);
    assert.ok(
      Array.from(guild.scheduledEvents.cache.values()).some((e) => e.name === 'Evenement Undo')
    );
  });

  it('7. delete_channel et archive_channel alertent si un salon vocal heberge un evenement planifie/actif', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const voiceChan = guild._addChannel({
      chanId: '810000000000000060',
      chanName: 'vocal-event',
      type: ChannelType.GuildVoice,
    });

    guild._seedEvent({
      id: '750000000000000060',
      name: 'Concert Vocal',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: voiceChan.id,
      status: GuildScheduledEventStatus.Scheduled,
      scheduledStartTime: new Date(Date.now() + 86_400_000),
    });

    const delPrompt = await executeTool(
      'delete_channel',
      { channel: voiceChan.id },
      { guild, member: owner, mode: 'agent', confirmed: false }
    );
    assert.equal(delPrompt.needsApproval, true);
    assert.match(delPrompt.approval.summaryLines.join('\n'), /Evenement planifie "Concert Vocal"/);

    const archRes = await executeTool(
      'archive_channel',
      { channel: voiceChan.id },
      { guild, member: owner, mode: 'agent' }
    );
    assert.equal(archRes.ok, true);
    assert.match(archRes.result, /Evenement planifie "Concert Vocal"/);
  });

  it('8. /plan, /import, /brouillon, rollback 300s, Anti-Nuke, Audit Logs, /export et format.js', async () => {
    const guild = makeGuild();
    const owner = makeMember({ id: 'owner-1' });
    const nonOwnerAdmin = makeMember({
      id: 'admin-non-owner',
      perms: ['Administrator'],
      highestPosition: 50,
    });
    const modEvents = makeMember({
      id: 'mod-ev',
      perms: ['ViewChannel', 'ManageEvents'],
      highestPosition: 20,
    });

    const pubChan = guild._addChannel({
      chanId: '810000000000000070',
      chanName: 'general',
      type: ChannelType.GuildText,
    });
    const secretVoice = guild._addChannel({
      chanId: '810000000000000071',
      chanName: 'vocal-prive',
      type: ChannelType.GuildVoice,
      privateHidden: true,
    });

    const startFuture = new Date(Date.now() + 86_400_000).toISOString();
    const endFuture = new Date(Date.now() + 93_600_000).toISOString();

    // Plan creant un salon vocal + un evenement sans end_time dessus -> valide + execution + rollback 300s
    const importScript = JSON.stringify({
      summary: 'Creer salon vocal et lancer evenement',
      steps: [
        { tool: 'create_channel', args: { name: 'Scene Tournoi', type: 'voice' } },
        {
          tool: 'create_event',
          args: {
            title: 'Finale Tournoi',
            location: 'Scene Tournoi',
            description: 'Grande finale',
            start_time: startFuture,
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
    assert.equal(imported.plan.steps.length, 2);
    assert.equal(imported.security.hasDestructive, false);

    let lastPlanReply = null;
    const planId = await plans.createPlanRequest({
      interaction: {
        editReply: async (p) => {
          lastPlanReply = p;
          return { id: 'msg-plan-ev-1', edit: async () => {} };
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

    assert.ok(Array.from(guild.channels.cache.values()).some((c) => c.name === 'Scene Tournoi'));
    assert.ok(Array.from(guild.scheduledEvents.cache.values()).some((e) => e.name === 'Finale Tournoi'));
    assert.ok(extractV2Buttons(lastPlanReply).some((b) => b.custom_id === `plan:rollback:${planId}`));

    // Rollback 300s -> supprime l'evenement et le salon vocal crees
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
      Array.from(guild.scheduledEvents.cache.values()).some((e) => e.name === 'Finale Tournoi'),
      false
    );
    assert.equal(
      Array.from(guild.channels.cache.values()).some((c) => c.name === 'Scene Tournoi'),
      false
    );

    // delete_event marque hasDestructive = true dans validateAndAnalyzePlan
    const delAnalyze = planner.validateAndAnalyzePlan(
      { summary: 'Supprimer event', steps: [{ tool: 'delete_event', args: { event: 'ev-1' } }] },
      guild,
      owner
    );
    assert.equal(delAnalyze.ok, true);
    assert.equal(delAnalyze.security.hasDestructive, true);

    // Validation hors-ligne (/brouillon)
    const offMissingEnd = planner.validateOfflinePlanSteps({
      summary: 'Externe invalide',
      steps: [
        {
          tool: 'create_event',
          args: {
            title: 'Meetup',
            location: 'Paris',
            entity_type: 'external',
            start_time: startFuture,
          },
        },
      ],
    });
    assert.equal(offMissingEnd.ok, false);
    assert.match(offMissingEnd.error, /end_time/);

    const offWarn = planner.validateOfflinePlanSteps({
      summary: 'Sans type ni fin',
      steps: [
        {
          tool: 'create_event',
          args: {
            title: 'Meetup Vocal',
            location: 'Vocal General',
            start_time: startFuture,
          },
        },
        {
          tool: 'modify_event',
          args: {
            event: '750000000000000099',
            title: 'Nouveau Titre',
            end_time: endFuture,
          },
        },
        {
          tool: 'delete_event',
          args: { event: 'Ancien Event' },
        },
      ],
    });
    assert.equal(offWarn.ok, true);
    assert.ok(offWarn.warnings.some((w) => w.includes('end_time')));
    assert.ok(offWarn.warnings.some((w) => w.includes('delete_*')));

    // Anti-Nuke : motif de raid dans create_event + suppressions en masse + rafale
    const raidEventPlan = {
      summary: 'Raid Event',
      steps: [
        {
          tool: 'create_event',
          args: {
            title: 'Hacked by BadActor',
            location: 'Raided by BadActor',
            description: 'Owned by Evil',
            start_time: startFuture,
            end_time: endFuture,
          },
        },
      ],
    };
    const raidCheck = antiNuke.inspectPlanForAntiNuke(raidEventPlan, guild, nonOwnerAdmin);
    assert.equal(raidCheck.blocked, true);
    assert.ok(raidCheck.triggers.includes('raid_name_pattern'));

    const massDelEventsPlan = {
      summary: 'Mass delete',
      steps: [
        { tool: 'delete_event', args: { event: 'e1' } },
        { tool: 'delete_event', args: { event: 'e2' } },
        { tool: 'delete_event', args: { event: 'e3' } },
      ],
    };
    const massDelCheck = antiNuke.inspectPlanForAntiNuke(massDelEventsPlan, guild, nonOwnerAdmin);
    assert.equal(massDelCheck.blocked, true);
    assert.ok(massDelCheck.triggers.includes('mass_deletion'));

    assert.equal(antiNuke.classifyToolKind('create_event'), 'creation');
    assert.equal(antiNuke.classifyToolKind('modify_event'), 'mutation');
    assert.equal(antiNuke.classifyToolKind('delete_event'), 'deletion');

    // Audit Logs /suggestions
    assert.ok(
      auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.GuildScheduledEventCreate)
    );
    assert.ok(
      auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.GuildScheduledEventUpdate)
    );
    assert.ok(
      auditSuggestions.WATCHED_AUDIT_ACTIONS.has(AuditLogEvent.GuildScheduledEventDelete)
    );
    const describedEventUpdate = auditSuggestions.describeAuditEntry(
      {
        action: AuditLogEvent.GuildScheduledEventUpdate,
        targetId: '750000000000000080',
        executorId: owner.id,
        target: { name: 'Tournoi Annuel' },
        changes: [
          { key: 'location', old: 'Ancien lieu', new: 'Nouveau Stade' },
          { key: 'scheduled_end_time', new: endFuture },
        ],
      },
      guild
    );
    assert.equal(describedEventUpdate.isScheduledEvent, true);
    assert.match(describedEventUpdate.summaryLine, /Modification d evenement/);
    assert.match(describedEventUpdate.summaryLine, /Tournoi Annuel/);
    assert.match(describedEventUpdate.summaryLine, /Nouveau Stade/);

    // Contexte etendu planner + prompt proactif exclut delete_event
    guild._seedEvent({
      id: '750000000000000088',
      name: 'Soiree Externe Export',
      entityType: GuildScheduledEventEntityType.External,
      entityMetadata: { location: 'Place Publique' },
      scheduledStartTime: new Date(startFuture),
      scheduledEndTime: new Date(endFuture),
      description: 'Desc export',
    });
    guild._seedEvent({
      id: '750000000000000089',
      name: 'Reunion Privee Cachee',
      entityType: GuildScheduledEventEntityType.Voice,
      channel: secretVoice.id,
      scheduledStartTime: new Date(startFuture),
    });
    const extCtx = await planner.buildExtendedGuildContext(guild, owner);
    assert.match(extCtx, /Evenements planifies/);
    assert.match(extCtx, /Soiree Externe Export/);
    const proPrompt = planner.buildProactivePlannerSystemPrompt(extCtx);
    assert.doesNotMatch(proPrompt, /- delete_event :/);

    // /export inclut Fin et filtre evenements prives
    const expMod = await serverExport.buildServerExport({
      guild,
      member: modEvents,
      client: { user: { username: 'CIVIS' } },
    });
    assert.match(expMod.markdown, /Soiree Externe Export/);
    assert.match(expMod.markdown, /\*\*Fin\*\* :/);
    assert.doesNotMatch(expMod.markdown, /Reunion Privee Cachee/);

    // Guide /import & format.js
    const guide = planImport.buildAiJsonGuideMarkdown();
    assert.match(guide, /create_event/);
    assert.match(guide, /modify_event/);
    assert.match(guide, /delete_event/);
    assert.match(
      buildActionPrefix('modify_event', { event: 'Tournoi', title: 'Tournoi v2' }),
      /evenement "Tournoi" -> "Tournoi v2"/
    );
    assert.match(
      formatActionPill('delete_event', { event: 'Tournoi' }),
      /evenement \*\*"Tournoi"\*\*/
    );
  });
});
