const path = require('node:path');
const { createHash } = require('node:crypto');
const { ActionRowBuilder, MessageFlags, ModalBuilder, SlashCommandBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { createUserKeyStore } = require('../agent/user-keys');
const { defaultKeyOptions } = require('../agent/master-key');
const { createRateLimiter } = require('../agent/rate-limit');

const data = path.join(__dirname, '../../data');
const imageKeys = createUserKeyStore(path.join(data, 'images'), defaultKeyOptions(data));
const imageLimit = createRateLimiter({ cooldownMs: 30000 });
const providers = {
  openai: { label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'gpt-image-2.5-flare' },
  deftrouter: { label: 'Deftrouter', url: 'https://api.deftrouter.com/v1', model: 'gpt-image-2' },
};

function providerOption(option) {
  return option.setName('fournisseur').setDescription('Compte à utiliser').setRequired(true)
    .addChoices(...Object.entries(providers).map(([value, p]) => ({ name: p.label + ' · ' + p.model, value })));
}

const imageCommand = new SlashCommandBuilder()
  .setName('image').setDescription('Images à la demande avec ta propre clé')
  .addSubcommand(sub => sub.setName('configurer').setDescription('Enregistrer ou remplacer la clé image')
    .addStringOption(providerOption))
  .addSubcommand(sub => sub.setName('generer').setDescription('Créer une image privée (appel payant)')
    .addStringOption(providerOption)
    .addStringOption(opt => opt.setName('description').setDescription('Texte envoyé au fournisseur').setRequired(true)))
  .addSubcommand(sub => sub.setName('oublier').setDescription('Effacer uniquement la clé image'));

function reply(interaction, content) {
  return interaction.reply({ content, flags: MessageFlags.Ephemeral });
}

function enabled(interaction, channels) {
  return Boolean(interaction.guildId && interaction.channelId && channels?.split(',').some(id => id.trim() === interaction.channelId));
}

async function saveImageKey(interaction, { store = imageKeys, channels = process.env.CIVIS_IMAGE_CHANNEL_IDS } = {}) {
  const id = interaction.customId.slice('image-key:'.length);
  if (!Object.hasOwn(providers, id) || !enabled(interaction, channels)) {
    return reply(interaction, 'Configuration indisponible dans ce salon.');
  }
  const p = providers[id];
  let saved = false;
  try {
    const imageKey = interaction.fields.getTextInputValue('key');
    saved = store.setUserConfig(interaction.user.id, {
      provider: id === 'openai' ? 'openai' : 'custom',
      customUrl: p.url,
      model: p.model,
      apiKey: imageKey,
    }).ok;
  } catch {
    // Ne pas exposer le contenu de la modale dans les erreurs.
  }
  return reply(interaction, saved
    ? 'Clé image enregistrée pour ' + p.label + '. Chaque génération peut être facturée.'
    : 'Clé image non enregistrée. Vérifie la clé et le stockage du bot.');
}

async function generate(id, cfg, prompt, requestId, fetchFn, uploadLimit) {
  const headers = { Authorization: 'Bearer ' + cfg.apiKey, 'Content-Type': 'application/json' };
  if (id === 'deftrouter') {
    // Une interaction, une clé stable, sans transmettre l'identifiant Discord.
    headers['Idempotency-Key'] = createHash('sha256').update('image-' + requestId).digest('hex');
  }
  const response = await fetchFn(providers[id].url + '/images/generations', {
    method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(180000),
    body: JSON.stringify({ model: providers[id].model, prompt }),
  });
  if (response.status === 402) return { content: 'Crédit insuffisant. Vérifie ton compte avant de relancer.' };
  if (response.status === 429) return { content: 'Limite du fournisseur atteinte. Aucune relance automatique.' };
  if ([401, 403].includes(response.status)) return { content: 'Accès refusé. Vérifie ta clé image et les droits du modèle.' };
  if (!response.ok) throw new Error('Échec de la génération');
  const encoded = (await response.json())?.data?.[0]?.b64_json;
  if (typeof encoded !== 'string' || !encoded) throw new Error('Image absente');
  const attachment = Buffer.from(encoded, 'base64');
  if (attachment.length > uploadLimit) {
    return { content: 'Image générée trop volumineuse pour cet envoi. Vérifie ton historique avant de réessayer.' };
  }
  const jpg = attachment.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  const png = attachment.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (!jpg && !png) throw new Error('Format inattendu');
  return { files: [{ attachment, name: jpg ? 'image.jpg' : 'image.png' }] };
}

async function handleImage(interaction, {
  store = imageKeys, channels = process.env.CIVIS_IMAGE_CHANNEL_IDS, limiter = imageLimit, fetchFn = fetch,
} = {}) {
  const uid = interaction.user.id;
  const sub = interaction.options.getSubcommand();
  if (sub === 'oublier') {
    try {
      store.clearUserConfig(uid);
    } catch {
      return reply(interaction, 'Impossible de confirmer la suppression de la clé image.');
    }
    return reply(interaction, 'Aucune clé image conservée.');
  }
  if (!enabled(interaction, channels)) return reply(interaction, 'Images désactivées dans ce salon.');
  const id = interaction.options.getString('fournisseur');
  if (!Object.hasOwn(providers, id)) return reply(interaction, 'Fournisseur inconnu.');
  const provider = providers[id];
  if (sub === 'configurer') {
    const field = new TextInputBuilder().setCustomId('key').setLabel('Clé API pour les images')
      .setStyle(TextInputStyle.Short).setRequired(true).setMinLength(8).setMaxLength(512);
    return interaction.showModal(new ModalBuilder().setCustomId('image-key:' + id)
      .setTitle('Images · ' + provider.label).addComponents(new ActionRowBuilder().addComponents(field)));
  }
  if (sub !== 'generer') return;
  let cfg;
  try {
    cfg = store.getUserConfig(uid);
  } catch {
    return reply(interaction, 'Impossible de lire la clé image.');
  }
  if (!cfg || cfg.baseUrl !== provider.url) {
    return reply(interaction, 'Utilise /image configurer pour ce fournisseur. Ta clé de discussion reste séparée.');
  }
  const limit = limiter.acquire(uid);
  if (!limit.ok) return reply(interaction, limit.message);
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const prompt = interaction.options.getString('description', true);
    if (!prompt.trim()) return await interaction.editReply({ content: 'La description est vide.' });
    let payload;
    try {
      payload = await generate(id, cfg, prompt, interaction.id, fetchFn, interaction.attachmentSizeLimit ?? 10 * 1024 * 1024);
    } catch {
      payload = { content: 'Résultat indisponible. Vérifie ta consommation avant de relancer pour éviter une double facturation.' };
    }
    try {
      return await interaction.editReply(payload);
    } catch {
      // Le fournisseur a pu facturer l’image même si Discord refuse la pièce jointe.
      return await interaction.editReply({
        content: 'Échec de la livraison Discord. Vérifie ton historique avant de relancer.',
      });
    }
  } finally {
    limiter.release(uid);
  }
}

module.exports = { imageCommand, handleImage, saveImageKey };
