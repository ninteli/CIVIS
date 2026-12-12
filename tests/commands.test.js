const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { registerCommands, handleInteraction } = require('../src/discord/commands');

describe('Enregistrement des commandes slash (commands.js)', () => {
  it('enregistre les commandes globalement une seule fois et nettoie les commandes par serveur', async () => {
    const globalCalls = [];
    const guildCalls = [];

    const mockClient = {
      application: {
        commands: {
          set: async (data) => {
            globalCalls.push(data);
          },
        },
      },
      guilds: {
        cache: new Map([
          [
            'guild-1',
            {
              name: 'Serveur 1',
              commands: {
                set: async (data) => {
                  guildCalls.push({ guild: 'guild-1', data });
                },
              },
            },
          ],
          [
            'guild-2',
            {
              name: 'Serveur 2',
              commands: {
                set: async (data) => {
                  guildCalls.push({ guild: 'guild-2', data });
                },
              },
            },
          ],
        ]),
      },
    };

    await registerCommands(mockClient);

    assert.equal(globalCalls.length, 1);
    assert.ok(Array.isArray(globalCalls[0]) && globalCalls[0].length > 0);
    const names = globalCalls[0].map((c) => c.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(names.includes('ask'), 'La commande /ask doit etre enregistree');
    const askCmd = globalCalls[0].find((c) => c.name === 'ask');
    const askOptionNames = (askCmd?.options || []).map((o) => o.name);
    assert.deepEqual(askOptionNames, ['question', 'serveur', 'salon', 'role', 'fichier', 'prive']);
    assert.ok(names.includes('plan'), 'La commande /plan doit etre enregistree');
    assert.ok(!names.includes('agent'), 'La commande /agent ne doit plus etre enregistree');
    assert.ok(names.includes('export'), 'La commande /export doit etre enregistree');
    assert.ok(names.includes('import'), 'La commande /import doit etre enregistree');
    assert.ok(names.includes('brouillon'), 'La commande /brouillon doit etre enregistree');
    assert.ok(names.includes('Demander à CIVIS…'), 'Menu contextuel Demander a CIVIS doit etre enregistre');
    assert.ok(names.includes('Résumer / Expliquer'), 'Menu contextuel Resumer / Expliquer doit etre enregistre');
    assert.ok(names.includes('Traduire'), 'Menu contextuel Traduire doit etre enregistre');

    for (const cmd of globalCalls[0]) {
      assert.deepEqual(
        cmd.integration_types,
        [0, 1],
        `La commande "${cmd.name}" doit supporter GuildInstall (0) et UserInstall (1)`
      );
      assert.deepEqual(
        cmd.contexts,
        [0, 1, 2],
        `La commande "${cmd.name}" doit supporter Guild (0), BotDM (1) et PrivateChannel (2)`
      );
    }

    assert.deepEqual(guildCalls, [
      { guild: 'guild-1', data: [] },
      { guild: 'guild-2', data: [] },
    ]);
  });

  it('ignore une interaction slash /agent desormais supprimee', async () => {
    let replied = false;
    let deferred = false;
    await handleInteraction({
      isButton: () => false,
      isModalSubmit: () => false,
      isStringSelectMenu: () => false,
      isChannelSelectMenu: () => false,
      isMessageContextMenuCommand: () => false,
      isChatInputCommand: () => true,
      commandName: 'agent',
      guild: { id: 'guild-1' },
      channel: { id: 'chan-1' },
      channelId: 'chan-1',
      user: { id: 'u-1', username: 'Tester' },
      member: null,
      options: { getString: () => 'cree un salon' },
      reply: async () => {
        replied = true;
      },
      deferReply: async () => {
        deferred = true;
      },
    });

    assert.equal(replied, false);
    assert.equal(deferred, false);
  });
});
