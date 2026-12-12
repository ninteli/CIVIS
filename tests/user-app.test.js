const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const {
  ButtonStyle,
  ComponentType,
  GatewayIntentBits,
  InteractionContextType,
  MessageFlags,
  Partials,
} = require('discord.js');

const config = require('../config');
const client = require('../src/discord/client');
const registerEvents = require('../src/discord/events');
const { handleInteraction } = require('../src/discord/commands');
const userApp = require('../src/discord/user-app');
const { SAFE_ALLOWED_MENTIONS } = require('../src/discord/format');
const {
  V2_FLAG,
  V2_EPHEMERAL_FLAGS,
  extractV2Text,
  extractV2Buttons,
  toPlainComponent,
} = require('../src/discord/ui-v2');
const brain = require('../src/agent/brain');
const llm = require('../src/agent/llm');
const memory = require('../src/agent/memory');
const planner = require('../src/agent/planner');
const rateLimit = require('../src/agent/rate-limit');
const userKeys = require('../src/agent/user-keys');
const { executeTool } = require('../src/agent/tool-executor');

const origLlmChat = llm.chat;
const origFetch = globalThis.fetch;
const origGetUserConfig = userKeys.getUserConfig;
const origGetUserStatus = userKeys.getUserStatus;

afterEach(() => {
  llm.chat = origLlmChat;
  globalThis.fetch = origFetch;
  userKeys.getUserConfig = origGetUserConfig;
  userKeys.getUserStatus = origGetUserStatus;
  userApp.clearAllPending();
  rateLimit.clearAll();
});

describe('Mode User App CIVIS (commandes, menus contextuels, MP et atelier hors-ligne)', () => {
  it('1. Commandes serveur sans guild affichent la carte Alpha fermee (Discord + GitHub) en V2 ephemere', async () => {
    const serverOnlyCommands = [
      { name: 'agent', opts: { getString: () => 'cree un salon' } },
      { name: 'plan', opts: { getString: () => 'cree une categorie' } },
      { name: 'export', opts: { getBoolean: () => null } },
      { name: 'import', opts: { getAttachment: () => null, getString: () => '{}' } },
      { name: 'set', opts: { getSubcommand: () => 'logs' } },
      { name: 'set', opts: { getSubcommand: () => 'suggestions' } },
      { name: 'debugmod', opts: {} },
    ];

    for (const ctx of [InteractionContextType.Guild, InteractionContextType.BotDM]) {
      for (const spec of serverOnlyCommands) {
        let replyPayload = null;
        await handleInteraction({
          isButton: () => false,
          isModalSubmit: () => false,
          isMessageContextMenuCommand: () => false,
          isChatInputCommand: () => true,
          commandName: spec.name,
          guild: null,
          guildId: ctx === InteractionContextType.Guild ? 'third-party-guild-1' : null,
          context: ctx,
          channel: null,
          channelId: 'chan-ext-1',
          user: { id: 'u-alpha-1', username: 'Tester' },
          member: null,
          options: spec.opts,
          reply: async (p) => {
            replyPayload = p;
          },
        });

        assert.ok(replyPayload, `Reponse attendue pour /${spec.name} (context=${ctx})`);
        assert.equal(replyPayload.flags, V2_EPHEMERAL_FLAGS);
        const text = extractV2Text(replyPayload);
        assert.match(text, /serveur Discord/);
        assert.match(text, /alpha fermée/i);
        if (ctx === InteractionContextType.Guild) {
          assert.match(text, /application utilisateur/i);
        }

        const buttons = extractV2Buttons(replyPayload);
        const linkUrls = buttons
          .filter((b) => b.style === ButtonStyle.Link)
          .map((b) => b.url);
        assert.ok(
          linkUrls.includes(config.closedAlphaInviteUrl),
          `Lien alpha fermee manquant pour /${spec.name}`
        );
        assert.ok(
          linkUrls.includes(config.githubRepoUrl),
          `Lien GitHub manquant pour /${spec.name}`
        );
      }
    }
  });

  it('2. /ask hors serveur : public par defaut, prive:true avec Partager ici, App Directory ok, isolation memoire et blocage outils serveur', async () => {
    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;

    // Prompt sans guild ne contient pas list_channels/list_roles mais garde search_app_directory
    const userAppPrompt = brain.buildSystemPrompt('chat', { hasGuild: false });
    assert.match(userAppPrompt, /search_app_directory/);
    assert.doesNotMatch(userAppPrompt, /list_channels/);
    assert.doesNotMatch(userAppPrompt, /list_roles/);

    // executeTool bloque list_channels sans guild mais autorise search_app_directory sans guild
    const deniedGuildTool = await executeTool('list_channels', {}, { guild: null, mode: 'chat' });
    assert.equal(deniedGuildTool.ok, false);
    assert.match(deniedGuildTool.error, /serveur Discord/);

    const appDirRes = await executeTool(
      'search_app_directory',
      { query: 'tickets', limit: 1 },
      {
        guild: null,
        mode: 'chat',
        fetchFn: async () => ({
          ok: true,
          status: 200,
          async json() {
            return {
              results: [
                {
                  type: 1,
                  data: {
                    id: '9988776655',
                    name: 'TicketHelper',
                    description: 'Gestion de tickets',
                    categories: [{ name: 'Services' }],
                  },
                },
              ],
            };
          },
        }),
      }
    );
    assert.equal(appDirRes.ok, true);
    assert.match(appDirRes.result, /TicketHelper/);

    // Isolation stricte de memoire entre deux utilisateurs sur un meme salon tiers
    const memKeyA = userApp.resolveChatMemoryKey({
      guild: null,
      channelId: 'ext-chan-1',
      userId: 'user-a',
      context: InteractionContextType.Guild,
    });
    const memKeyB = userApp.resolveChatMemoryKey({
      guild: null,
      channelId: 'ext-chan-1',
      userId: 'user-b',
      context: InteractionContextType.Guild,
    });
    assert.notEqual(memKeyA, memKeyB);
    memory.clearHistory(memKeyA);
    memory.clearHistory(memKeyB);

    const seenMessagesByCall = [];
    llm.chat = async (messages) => {
      seenMessagesByCall.push(messages);
      return {
        content: 'Bonjour en mode User App !',
        stats: { elapsedMs: 40, source: 'local', model: 'gemma3:1B' },
      };
    };

    // Appel /ask public par defaut hors guild
    let pubDefer = null;
    let pubEdit = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: null,
      guildId: 'ext-guild',
      context: InteractionContextType.Guild,
      channel: null,
      channelId: 'ext-chan-1',
      user: { id: 'user-a', username: 'Alice' },
      member: null,
      options: {
        getString: (k) => (k === 'question' ? 'Mon secret est alpha-123' : null),
        getBoolean: () => null,
        getAttachment: () => null,
      },
      deferReply: async (opts) => {
        pubDefer = opts;
      },
      editReply: async (p) => {
        pubEdit = p;
      },
    });
    assert.deepEqual(pubDefer, {});
    assert.equal(pubEdit.flags, V2_FLAG);
    assert.match(extractV2Text(pubEdit), /Bonjour en mode User App/);

    // Deuxieme utilisateur dans le meme salon tiers ne recoit pas la memoire du premier
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: null,
      guildId: 'ext-guild',
      context: InteractionContextType.Guild,
      channel: null,
      channelId: 'ext-chan-1',
      user: { id: 'user-b', username: 'Bob' },
      member: null,
      options: {
        getString: (k) => (k === 'question' ? 'Quel est le secret ?' : null),
        getBoolean: () => true,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      editReply: async (p) => {
        pubEdit = p;
      },
    });
    const bobPromptText = seenMessagesByCall[1].map((m) => m.content).join('\n');
    assert.doesNotMatch(bobPromptText, /alpha-123/);

    // Appel prive:true produit une reponse ephemere avec bouton Partager ici
    assert.equal(pubEdit.flags, V2_EPHEMERAL_FLAGS);
    const buttons = extractV2Buttons(pubEdit);
    assert.equal(buttons.length, 1);
    assert.match(buttons[0].custom_id, /^uapp:share:/);
    assert.match(buttons[0].label, /Partager ici/);

    memory.clearHistory(memKeyA);
    memory.clearHistory(memKeyB);
  });

  it('3. /ask et fetchTextAttachment : securite SSRF/taille/binaire et diagnostic JSON/Markdown', async () => {
    // Rejet URL hors Discord
    const evilRes = await userApp.fetchTextAttachment({
      name: 'export.md',
      contentType: 'text/markdown',
      size: 100,
      url: 'https://evil.example.com/export.md',
    });
    assert.equal(evilRes.ok, false);
    assert.match(evilRes.error, /Origine de fichier non autorisee/);

    // Rejet HTTP non securise
    const httpRes = await userApp.fetchTextAttachment({
      name: 'export.md',
      contentType: 'text/markdown',
      size: 100,
      url: 'http://cdn.discordapp.com/attachments/1/2/export.md',
    });
    assert.equal(httpRes.ok, false);

    // Rejet taille > 256 Ko
    const bigRes = await userApp.fetchTextAttachment({
      name: 'export.md',
      contentType: 'text/markdown',
      size: 300 * 1024,
      url: 'https://cdn.discordapp.com/attachments/1/2/export.md',
    });
    assert.equal(bigRes.ok, false);
    assert.match(bigRes.error, /volumineux/);

    // Rejet extension binaire
    const binRes = await userApp.fetchTextAttachment({
      name: 'image.png',
      contentType: 'image/png',
      size: 500,
      url: 'https://cdn.discordapp.com/attachments/1/2/image.png',
    });
    assert.equal(binRes.ok, false);
    assert.match(binRes.error, /Format de fichier non supporte/);

    // Rejet octets nuls (fichier binaire deguise en .txt)
    const nullByteRes = await userApp.fetchTextAttachment(
      {
        name: 'fake.txt',
        contentType: 'text/plain',
        size: 10,
        url: 'https://cdn.discordapp.com/attachments/1/2/fake.txt',
      },
      {
        fetchFn: async () => ({
          ok: true,
          status: 200,
          headers: new Map(),
          async text() {
            return 'abc\u0000def';
          },
        }),
      }
    );
    assert.equal(nullByteRes.ok, false);
    assert.match(nullByteRes.error, /binaire/);

    // Telechargement valide d un JSON CIVIS via /ask -> diagnostic transmis au LLM, memoire compacte
    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;

    const validPlanJson = JSON.stringify({
      summary: 'Creer espace entraide',
      steps: [{ tool: 'create_channel', args: { name: 'entraide', type: 'text' } }],
    });

    let seenRedirectOpt = null;
    globalThis.fetch = async (_url, opts) => {
      seenRedirectOpt = opts.redirect;
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(Buffer.byteLength(validPlanJson, 'utf8'))]]),
        async text() {
          return validPlanJson;
        },
      };
    };

    let capturedPrompt = null;
    llm.chat = async (messages) => {
      capturedPrompt = messages[messages.length - 1].content;
      return {
        content: 'Ton script JSON CIVIS est valide et contient 1 etape.',
        stats: { elapsedMs: 55, source: 'local', model: 'gemma3:1B' },
      };
    };

    let askReply = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: null,
      context: InteractionContextType.BotDM,
      channel: null,
      channelId: 'dm-ch-1',
      user: { id: 'u-att-1', username: 'Claire' },
      member: null,
      options: {
        getString: (k) => (k === 'question' ? 'Verifie ce plan' : null),
        getBoolean: () => false,
        getAttachment: (k) =>
          k === 'fichier'
            ? {
                name: 'plan.json',
                contentType: 'application/json',
                size: Buffer.byteLength(validPlanJson, 'utf8'),
                url: 'https://cdn.discordapp.com/attachments/1/2/plan.json',
              }
            : null,
      },
      deferReply: async () => {},
      editReply: async (p) => {
        askReply = p;
      },
    });

    assert.equal(seenRedirectOpt, 'error');
    assert.match(capturedPrompt, /<<<FICHIER: plan\.json>>>/);
    assert.match(capturedPrompt, /Script JSON CIVIS valide \(1 etape\(s\)\)/);
    assert.match(extractV2Text(askReply), /valide/);

    // La memoire conserve une trace compacte sans tout le contenu du fichier
    const hist = memory.getHistory('dm:u-att-1');
    assert.equal(hist[0].content, '[Piece jointe : plan.json]\nVerifie ce plan');
    memory.clearHistory('dm:u-att-1');
  });

  it('4. /brouillon et validation hors-ligne : rejette erreurs, retry JSON, produit fichier .json pret pour /import', async () => {
    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;

    // validateOfflinePlanSteps rejette outil inconnu, permission inconnue et @everyone dans AutoMod
    const badTool = planner.validateOfflinePlanSteps({
      summary: 'Test',
      steps: [{ tool: 'hack_server', args: {} }],
    });
    assert.equal(badTool.ok, false);
    assert.match(badTool.error, /outil inconnu/i);

    const badPerm = planner.validateOfflinePlanSteps({
      summary: 'Test',
      steps: [
        {
          tool: 'set_channel_permissions',
          args: { channel: 'general', role: '@everyone', allow: ['FakePermission'] },
        },
      ],
    });
    assert.equal(badPerm.ok, false);
    assert.match(badPerm.error, /permission\(s\) Discord inconnue/i);

    const badAutoMod = planner.validateOfflinePlanSteps({
      summary: 'Test',
      steps: [
        {
          tool: 'create_automod_rule',
          args: {
            name: 'Spam',
            trigger_type: 'spam',
            block_message: true,
            exempt_roles: ['@everyone'],
          },
        },
      ],
    });
    assert.equal(badAutoMod.ok, false);
    assert.match(badAutoMod.error, /@everyone/);

    // Avertissements sur delete_* et Administrator
    const warnPlan = planner.validateOfflinePlanSteps({
      summary: 'Admin + delete',
      steps: [
        { tool: 'modify_role_perm', args: { role: 'Chef', add: ['Administrator'] } },
        { tool: 'delete_channel', args: { channel: 'ancien-salon' } },
      ],
    });
    assert.equal(warnPlan.ok, true);
    assert.equal(warnPlan.warnings.length, 2);

    // buildOfflineDraftPlan gere un retry sur JSON invalide puis valide avec export .md
    let calls = 0;
    const draftRes = await planner.buildOfflineDraftPlan({
      userText: 'Ajoute un salon entraide dans la categorie Communaute',
      exportMarkdown: '# Export Serveur\n- Categorie `Communaute` (`100000000000000010`)',
      authorId: 'u-draft-1',
      chatFn: async (messages) => {
        calls += 1;
        if (calls === 1) {
          assert.match(messages[0].content, /100000000000000010/);
          return {
            content: 'Voici ton plan : pas du JSON valide',
            stats: { elapsedMs: 30, source: 'local', model: 'qwen2.5:3B' },
          };
        }
        return {
          content: JSON.stringify({
            summary: 'Ajout du salon entraide',
            steps: [
              {
                tool: 'create_channel',
                args: { name: 'entraide', type: 'text', category: '100000000000000010' },
              },
            ],
          }),
          stats: { elapsedMs: 45, source: 'local', model: 'qwen2.5:3B' },
        };
      },
    });
    assert.equal(calls, 2);
    assert.equal(draftRes.ok, true);
    assert.match(draftRes.filename, /^civis-plan-ajout-du-salon-entraide-\d{8}-\d{4}\.json$/);
    const parsedFile = JSON.parse(draftRes.jsonString);
    assert.equal(parsedFile.steps[0].args.category, '100000000000000010');

    // Commande /brouillon en mode prive:true + partage public
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      async text() {
        return '# Export\n- Salon `#general` (`100000000000000020`)';
      },
    });
    llm.chat = async () => ({
      content: JSON.stringify({
        summary: 'Mettre general en lecture seule',
        steps: [
          {
            tool: 'set_channel_permissions',
            args: {
              channel: '100000000000000020',
              role: '@everyone',
              deny: ['SendMessages'],
            },
          },
        ],
      }),
      stats: { elapsedMs: 60, source: 'local', model: 'qwen2.5:3B' },
    });

    let deferOpts = null;
    let draftPayload = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'brouillon',
      guild: null,
      context: InteractionContextType.BotDM,
      channel: null,
      channelId: 'dm-draft',
      user: { id: 'u-draft-cmd', username: 'Marc' },
      member: null,
      options: {
        getString: (k) => (k === 'demande' ? 'Passe general en lecture seule' : null),
        getBoolean: (k) => (k === 'prive' ? true : null),
        getAttachment: (k) =>
          k === 'export'
            ? {
                name: 'export-serveur.md',
                contentType: 'text/markdown',
                size: 64,
                url: 'https://cdn.discordapp.com/attachments/1/2/export-serveur.md',
              }
            : null,
      },
      deferReply: async (opts) => {
        deferOpts = opts;
      },
      editReply: async (p) => {
        draftPayload = p;
      },
    });

    assert.equal(deferOpts.flags, MessageFlags.Ephemeral);
    assert.equal(draftPayload.flags, V2_EPHEMERAL_FLAGS);
    assert.equal(draftPayload.files.length, 1);
    assert.match(draftPayload.files[0].name, /^civis-plan-.*\.json$/);
    const plainCard = toPlainComponent(draftPayload.components[0]);
    const fileComp = plainCard.components.find((c) => c.type === ComponentType.File);
    assert.ok(fileComp);
    assert.equal(fileComp.file.url, `attachment://${draftPayload.files[0].name}`);
    const shareBtn = extractV2Buttons(draftPayload).find((b) =>
      String(b.custom_id || '').startsWith('uapp:share:')
    );
    assert.ok(shareBtn);

    // Clic sur Partager ici republie avec la piece jointe
    let updatedMsg = null;
    let followedUpMsg = null;
    await handleInteraction({
      isButton: () => true,
      customId: shareBtn.custom_id,
      user: { id: 'u-draft-cmd' },
      update: async (p) => {
        updatedMsg = p;
      },
      followUp: async (p) => {
        followedUpMsg = p;
      },
      reply: async () => {},
    });
    assert.ok(updatedMsg);
    assert.ok(followedUpMsg);
    assert.equal(followedUpMsg.flags, V2_FLAG);
    assert.deepEqual(followedUpMsg.allowedMentions, SAFE_ALLOWED_MENTIONS);
    assert.equal(followedUpMsg.files.length, 1);
    assert.equal(followedUpMsg.files[0].name, draftPayload.files[0].name);
  });

  it('5. Menus contextuels sur messages (Demander a CIVIS modal, Resumer, Traduire) et bouton Partager ici', async () => {
    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;

    // A. Message vide -> warning ephemere
    let emptyCtxReply = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => true,
      commandName: userApp.CONTEXT_MENU_NAMES.SUMMARIZE,
      user: { id: 'u-ctx-1' },
      targetMessage: { content: '', embeds: [], attachments: new Map(), author: { username: 'Bob' } },
      reply: async (p) => {
        emptyCtxReply = p;
      },
    });
    assert.equal(emptyCtxReply.flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(emptyCtxReply), /Message vide/);

    // B. Demander a CIVIS... -> ouvre une modale avec customId uapp:ask_modal:...
    let shownModal = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => true,
      commandName: userApp.CONTEXT_MENU_NAMES.ASK_MESSAGE,
      user: { id: 'u-ctx-1' },
      targetMessage: {
        content: 'Regle 1 : soyez courtois sur le serveur.',
        embeds: [],
        attachments: new Map(),
        author: { username: 'Admin' },
      },
      showModal: async (m) => {
        shownModal = m.toJSON();
      },
    });
    assert.ok(shownModal);
    assert.match(shownModal.custom_id, /^uapp:ask_modal:/);

    // Un autre utilisateur ne peut pas soumettre cette modale
    let stolenReply = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => true,
      customId: shownModal.custom_id,
      user: { id: 'u-thief' },
      fields: { getTextInputValue: () => 'Explique' },
      reply: async (p) => {
        stolenReply = p;
      },
    });
    assert.equal(stolenReply.flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(stolenReply), /non autorisée/);

    // Soumission valide par l auteur -> reponse ephemere + bouton Partager ici
    let modalPromptSeen = null;
    llm.chat = async (messages) => {
      modalPromptSeen = messages[1].content;
      return {
        content: 'Ce message rappelle simplement de rester courtois.',
        stats: { elapsedMs: 35, source: 'local', model: 'gemma3:1B' },
      };
    };

    let modalDefer = null;
    let modalEdit = null;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => true,
      customId: shownModal.custom_id,
      user: { id: 'u-ctx-1' },
      fields: { getTextInputValue: () => 'Reformule plus clairement' },
      deferReply: async (opts) => {
        modalDefer = opts;
      },
      editReply: async (p) => {
        modalEdit = p;
      },
    });
    assert.equal(modalDefer.flags, MessageFlags.Ephemeral);
    assert.match(modalPromptSeen, /<<<MESSAGE_CIBLE \(auteur: Admin\)>>>/);
    assert.match(modalPromptSeen, /Reformule plus clairement/);
    assert.equal(modalEdit.flags, V2_EPHEMERAL_FLAGS);
    const shareBtn = extractV2Buttons(modalEdit)[0];
    assert.match(shareBtn.custom_id, /^uapp:share:/);

    // Un autre utilisateur ne peut pas cliquer sur Partager ici
    let unauthorizedShare = null;
    await handleInteraction({
      isButton: () => true,
      customId: shareBtn.custom_id,
      user: { id: 'u-thief' },
      reply: async (p) => {
        unauthorizedShare = p;
      },
    });
    assert.match(extractV2Text(unauthorizedShare), /non autorisée/);

    // L auteur partage -> update (bouton desactive) + followUp public, puis 2e clic bloque
    let updateCount = 0;
    let followUpPayload = null;
    await handleInteraction({
      isButton: () => true,
      customId: shareBtn.custom_id,
      user: { id: 'u-ctx-1' },
      update: async () => {
        updateCount += 1;
      },
      followUp: async (p) => {
        followUpPayload = p;
      },
      reply: async () => {},
    });
    assert.equal(updateCount, 1);
    assert.equal(followUpPayload.flags, V2_FLAG);
    assert.match(extractV2Text(followUpPayload), /rester courtois/);

    let replayReply = null;
    await handleInteraction({
      isButton: () => true,
      customId: shareBtn.custom_id,
      user: { id: 'u-ctx-1' },
      reply: async (p) => {
        replayReply = p;
      },
    });
    assert.match(extractV2Text(replayReply), /expirée/i);

    rateLimit.clearAll();

    // C. Traduire en 1 clic
    let translateResult = null;
    llm.chat = async () => ({
      content: 'Langue détectée : anglais\n\nBienvenue sur le serveur !',
      stats: { elapsedMs: 25, source: 'local', model: 'gemma3:1B' },
    });
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => true,
      commandName: userApp.CONTEXT_MENU_NAMES.TRANSLATE,
      user: { id: 'u-ctx-2' },
      targetMessage: {
        content: 'Welcome to the server!',
        embeds: [],
        attachments: new Map(),
        author: { username: 'John' },
      },
      deferReply: async () => {},
      editReply: async (p) => {
        translateResult = p;
      },
    });
    assert.equal(translateResult.flags, V2_EPHEMERAL_FLAGS);
    assert.match(extractV2Text(translateResult), /Bienvenue sur le serveur/);
    assert.equal(extractV2Buttons(translateResult).length, 1);
  });

  it('6. Messages prives directs (BotDM) sans mention : client intents, chat libre et piece jointe', async () => {
    assert.ok(client.options.intents.has(GatewayIntentBits.DirectMessages));
    assert.ok(client.options.partials.includes(Partials.Channel));

    const handlers = {};
    const mockClient = {
      user: { id: 'bot-dm-1', tag: 'CIVIS#0001' },
      once: () => {},
      on: (ev, fn) => {
        handlers[ev] = fn;
      },
    };
    registerEvents(mockClient);

    userKeys.getUserConfig = () => null;
    userKeys.getUserStatus = () => null;
    memory.clearHistory('dm:u-dm-1');

    // DM vide -> carte d accueil DM
    const emptyReplies = [];
    await handlers.messageCreate({
      author: { id: 'u-dm-1', username: 'Luc', bot: false },
      guild: null,
      member: null,
      channel: { id: 'dm-chan-9' },
      attachments: new Map(),
      mentions: { has: () => false },
      content: '',
      reply: async (p) => emptyReplies.push(p),
    });
    assert.equal(emptyReplies.length, 1);
    assert.match(extractV2Text(emptyReplies[0]), /Message privé/);

    // DM libre sans @mention + memoire partagee avec /ask BotDM
    llm.chat = async () => ({
      content: 'Salut Luc ! Je t ecoute en message prive.',
      stats: { elapsedMs: 30, source: 'local', model: 'gemma3:1B' },
    });
    const textReplies = [];
    await handlers.messageCreate({
      author: { id: 'u-dm-1', username: 'Luc', bot: false },
      guild: null,
      member: null,
      channel: { id: 'dm-chan-9', sendTyping: async () => {} },
      attachments: new Map(),
      mentions: { has: () => false },
      content: 'Bonjour CIVIS, mon projet est Furcitivas.',
      reply: async (p) => textReplies.push(p),
    });
    assert.equal(textReplies.length, 1);
    assert.equal(textReplies[0].flags, V2_FLAG);
    assert.match(extractV2Text(textReplies[0]), /Salut Luc/);

    rateLimit.clearAll();

    // /ask en BotDM reutilise la meme cle dm:u-dm-1 et retrouve le contexte
    let seenDmPrompt = '';
    llm.chat = async (messages) => {
      seenDmPrompt = messages.map((m) => m.content).join('\n');
      return {
        content: 'Oui, ton projet est bien Furcitivas.',
        stats: { elapsedMs: 25, source: 'local', model: 'gemma3:1B' },
      };
    };
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'ask',
      guild: null,
      context: InteractionContextType.BotDM,
      channel: null,
      channelId: 'dm-chan-9',
      user: { id: 'u-dm-1', username: 'Luc' },
      member: null,
      options: {
        getString: (k) => (k === 'question' ? 'Rappelle-moi mon projet' : null),
        getBoolean: () => false,
        getAttachment: () => null,
      },
      deferReply: async () => {},
      editReply: async () => {},
    });
    assert.match(seenDmPrompt, /Furcitivas/);

    rateLimit.clearAll();

    // DM avec fichier .md joint
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      async text() {
        return '# Serveur Alpha\n- Salon #regles (123456789012345678)';
      },
    });
    let seenAttachmentInDm = '';
    llm.chat = async (messages) => {
      seenAttachmentInDm = messages[messages.length - 1].content;
      return {
        content: 'Fichier analyse avec succes.',
        stats: { elapsedMs: 40, source: 'local', model: 'gemma3:1B' },
      };
    };
    const fileDmReplies = [];
    await handlers.messageCreate({
      author: { id: 'u-dm-1', username: 'Luc', bot: false },
      guild: null,
      member: null,
      channel: { id: 'dm-chan-9', sendTyping: async () => {} },
      attachments: new Map([
        [
          'att-1',
          {
            name: 'export.md',
            contentType: 'text/markdown',
            size: 55,
            url: 'https://cdn.discordapp.com/attachments/1/2/export.md',
          },
        ],
      ]),
      mentions: { has: () => false },
      content: 'Resume cet export',
      reply: async (p) => fileDmReplies.push(p),
    });
    assert.match(seenAttachmentInDm, /<<<FICHIER: export\.md>>>/);
    assert.match(extractV2Text(fileDmReplies[0]), /Fichier analyse avec succes/);

    memory.clearHistory('dm:u-dm-1');
  });
});
