const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const { createUserKeyStore } = require('../src/agent/user-keys');
const { createRateLimiter } = require('../src/agent/rate-limit');
const { imageCommand, handleImage, saveImageKey } = require('../src/discord/images');

function scenario(t, fetchFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-images-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createUserKeyStore(dir);
  const sampleKey = randomUUID();
  const replies = [];
  const args = { store, fetchFn, channels: '111, 222', limiter: createRateLimiter({ cooldownMs: 30000 }) };
  const interaction = {
    user: { id: '42' }, channelId: '222', guildId: '123', id: '999',
    options: {
      getSubcommand: () => 'generer',
      getString: name => name === 'fournisseur' ? 'deftrouter' : 'été 🌱 東京',
    },
    fields: { getTextInputValue: () => sampleKey },
    customId: 'image-key:deftrouter',
    reply: p => replies.push(p), deferReply: p => replies.push(p), editReply: p => replies.push(p),
  };
  return { dir, store, interaction, args, replies, sampleKey };
}

test('clé dédiée, envoi unique et réponse privée', async t => {
  const requests = [];
  const s = scenario(t, async (url, opts) => {
    requests.push([url, opts]);
    return Response.json({ data: [{ b64_json: '/9j/2Q==' }] });
  });
  assert.equal(imageCommand.name, 'image');
  await saveImageKey(s.interaction, s.args);
  assert.ok(!fs.readFileSync(path.join(s.dir, 'user-keys.json'), 'utf8').includes(s.sampleKey));
  await handleImage(s.interaction, s.args);
  assert.equal(s.replies.at(-2).flags, MessageFlags.Ephemeral);
  assert.equal(s.replies.at(-1).files[0].name, 'image.jpg');
  await handleImage(s.interaction, s.args);
  assert.equal(requests.length, 1);
  const [url, opts] = requests[0];
  assert.equal(url, 'https://api.deftrouter.com/v1/images/generations');
  assert.equal(opts.redirect, 'error');
  assert.ok(opts.headers['Idempotency-Key']);
  assert.equal(opts.headers.Authorization, 'Bearer ' + s.sampleKey);
  assert.equal(JSON.parse(opts.body).prompt, 'été 🌱 東京');
  assert.ok(!JSON.stringify(s.replies).includes(s.sampleKey));
  s.interaction.options.getSubcommand = () => 'oublier';
  await handleImage(s.interaction, s.args);
  assert.equal(s.store.getUserConfig('42'), null);
});

test('sans autorisation du salon ou avec un autre fournisseur, aucun appel', async t => {
  let count = 0;
  const s = scenario(t, () => { count++; });
  await saveImageKey(s.interaction, s.args);
  await handleImage(s.interaction, { ...s.args, channels: '' });
  await handleImage({ ...s.interaction, channelId: '22' }, s.args);
  await handleImage({ ...s.interaction, guildId: null }, s.args);
  s.interaction.options.getString = () => 'openai';
  await handleImage(s.interaction, s.args);
  assert.equal(count, 0);
});

test('aucune relance après un refus, une coupure ou une réponse inexploitable', async t => {
  for (const result of [new Response('secret', { status: 429 }), new Error('secret'), Response.json({ data: [] })]) {
    let count = 0;
    const s = scenario(t, () => {
      count++;
      if (result instanceof Error) throw result;
      return result;
    });
    await saveImageKey(s.interaction, s.args);
    await handleImage(s.interaction, s.args);
    assert.equal(count, 1);
    assert.ok(s.replies.at(-1).content);
    assert.ok(!JSON.stringify(s.replies).includes('secret'));
  }
});

test('OpenAI reçoit uniquement la clé choisie, même si Discord refuse la pièce jointe', async t => {
  const requests = [];
  const s = scenario(t, async (url, opts) => {
    requests.push([url, opts]);
    return Response.json({ data: [{ b64_json: 'iVBORw0KGgo=' }] });
  });
  s.interaction.customId = 'image-key:openai';
  s.interaction.options.getString = key => key === 'fournisseur' ? 'openai' : 'pommes';
  await saveImageKey(s.interaction, s.args);
  s.interaction.editReply = async payload => {
    if (payload.files) throw new Error('Discord');
    s.replies.push(payload);
  };
  await handleImage(s.interaction, s.args);
  assert.equal(requests.length, 1);
  assert.equal(requests[0][0], 'https://api.openai.com/v1/images/generations');
  assert.equal(requests[0][1].headers.Authorization, 'Bearer ' + s.sampleKey);
  assert.match(s.replies.at(-1).content, /livraison Discord/);
});

test('une deuxième interaction simultanée ne lance pas une deuxième image', async t => {
  let calls = 0;
  const s = scenario(t, async () => {
    calls++;
    return Response.json({ data: [{ b64_json: '/9j/2Q==' }] });
  });
  await saveImageKey(s.interaction, s.args);
  await Promise.all([handleImage(s.interaction, s.args), handleImage(s.interaction, s.args)]);
  assert.equal(calls, 1);
});

test('la configuration ouvre une modale et ne demande pas la clé dans le salon', async t => {
  const s = scenario(t);
  s.interaction.options.getSubcommand = () => 'configurer';
  s.interaction.showModal = modal => s.replies.push(modal.toJSON());
  await handleImage(s.interaction, s.args);
  assert.equal(s.replies[0].custom_id, 'image-key:deftrouter');
  assert.equal(s.replies[0].components[0].components[0].custom_id, 'key');
  assert.equal(s.store.getUserConfig('42'), null);
});

test('crédit insuffisant ou image trop lourde, pas de nouvelle dépense', async t => {
  for (const response of [new Response(null, { status: 402 }), Response.json({ data: [{ b64_json: '/9j/2Q==' }] })]) {
    let calls = 0;
    const s = scenario(t, async () => { calls++; return response; });
    s.interaction.attachmentSizeLimit = 3;
    await saveImageKey(s.interaction, s.args);
    await handleImage(s.interaction, s.args);
    assert.equal(calls, 1);
    assert.match(s.replies.at(-1).content, /Crédit|volumineuse/);
  }
});
