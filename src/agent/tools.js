const searchAppDirectoryTool = {
  name: 'search_app_directory',
  description:
    'Recherche des bots ou applications Discord dans l App Directory officiel de Discord par mot-cle ou categorie.',
  parameters: {
    query:
      'Mot-cle de recherche (nom du bot, fonctionnalite ou besoin, ex: musique, moderation, tickets, welcome, quiz)',
    category:
      'Categorie optionnelle : jeux, divertissements, moderation, social, services (optionnel)',
    limit: 'Nombre maximum de resultats a afficher (1 a 10, defaut: 5, optionnel)',
  },
  requiredPermission: null,
  requiresGuild: false,
};

// Outils de LECTURE disponibles sans serveur installe (User App / MP)
const userAppReadTools = [searchAppDirectoryTool];

// Outils de LECTURE (pour /ask et @mention /chat)
const readTools = [
  {
    name: 'list_channels',
    description: 'Liste tous les salons du serveur avec leurs noms, types et categories.',
    parameters: {},
    requiredPermission: null,
  },
  {
    name: 'list_roles',
    description: 'Liste tous les roles du serveur avec leurs noms et couleurs.',
    parameters: {},
    requiredPermission: null,
  },
  {
    name: 'get_onboarding',
    description:
      'Lit la configuration actuelle de l Onboarding et de Salons et roles (salons par defaut, questions, options, roles/salons lies) avec un diagnostic de conformite.',
    parameters: {},
    requiredPermission: null,
  },
  {
    name: 'get_welcome_screen',
    description:
      'Lit la configuration actuelle de l Ecran de bienvenue du serveur (statut, description et salons mis en avant).',
    parameters: {},
    requiredPermission: null,
  },
  {
    name: 'list_automod_rules',
    description:
      'Liste les regles AutoMod du serveur (statut, declencheur, filtres, actions, exemptions). Reserve a ManageGuild.',
    parameters: {},
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'list_events',
    description:
      'Liste les evenements planifies du serveur (titre, lieu/salon, description, debut, fin, statut, ID).',
    parameters: {},
    requiredPermission: null,
  },
  searchAppDirectoryTool,
];

// Outils d'ACTION (pour /plan et l'execution d'actions serveur)
const actionTools = [
  {
    name: 'create_channel',
    description: 'Cree un SALON (texte, forum, annonce, voix ou conference) dans le serveur. NE PAS utiliser pour les roles.',
    parameters: {
      name: 'Nom du SALON (sans #). Ex: general, annonces, entraide, Salon Vocal',
      type: 'text (texte), forum, announcement (annonce), voice (voix) ou stage (conference) (defaut: text)',
      slowmode: 'Cooldown en secondes entre chaque message/post (0 = desactive, max 21600)',
      spoiler: 'true pour activer l option salon de spoiler (texte, annonce, forum), sinon false',
      nsfw: 'true si contenu sensible (limite d age), sinon false',
      category: 'ID Discord (recommande pour une categorie existante) ou nom de la categorie parente (optionnel)',
      category_hint: 'important / discussion / autre',
      topic: 'Description/sujet du salon texte, annonce ou forum (optionnel)',
    },
    requiredPermission: 'ManageChannels',
  },
  {
    name: 'create_role',
    description: 'Cree un ROLE dans le serveur (badge attribue aux membres, ex: Moderateur, VIP, Membre). Un role n est PAS un salon de discussion.',
    parameters: {
      name: 'Nom du ROLE (ex: Moderateur, VIP, Membre)',
      color: 'Couleur en hexadecimal (ex: #FF0000) ou nom (red, blue, green). Optionnel.',
      hoist: 'true pour afficher separement dans la liste des membres',
      mentionable: 'true pour que le role soit mentionnable',
    },
    requiredPermission: 'ManageRoles',
  },
  {
    name: 'modify_channel',
    description: 'Modifie un salon existant : nom, type (text/announcement), categorie, cooldown/slowmode, salon de spoiler, NSFW ou topic.',
    parameters: {
      channel: 'ID Discord (recommande pour un salon existant) ou nom du salon a modifier (sans #)',
      new_name: 'Nouveau nom (optionnel)',
      type: 'Nouveau type : text ou announcement uniquement (optionnel)',
      slowmode: 'Nouveau cooldown en secondes (0 = desactive, optionnel)',
      spoiler: 'Activer/desactiver l option salon de spoiler (true/false, optionnel)',
      nsfw: 'Nouveau statut NSFW (true/false, optionnel)',
      topic: 'Nouveau topic/description (optionnel)',
      category: 'ID Discord (recommande pour une categorie existante) ou nom de la categorie ou deplacer le salon (optionnel)',
    },
    requiredPermission: 'ManageChannels',
  },
  {
    name: 'modify_role_display',
    description: 'Modifie l apparence d un role : nom, couleur, hoist, mentionable. Ne touche PAS aux permissions.',
    parameters: {
      role: 'ID Discord (recommande pour un role existant) ou nom du role a modifier',
      new_name: 'Nouveau nom (optionnel)',
      color: 'Nouvelle couleur hex (ex: #00FF00) (optionnel)',
      hoist: 'Nouveau hoist (true/false, optionnel)',
      mentionable: 'Nouveau mentionable (true/false, optionnel)',
    },
    requiredPermission: 'ManageRoles',
  },
  {
    name: 'modify_role_perm',
    description: 'Modifie les PERMISSIONS d un role. Action sensible, a utiliser avec precaution.',
    parameters: {
      role: 'ID Discord (recommande pour un role existant) ou nom du role a modifier',
      add: 'Liste de permissions a ajouter (ex: ["ManageMessages", "KickMembers"])',
      remove: 'Liste de permissions a retirer (ex: ["Administrator"])',
    },
    requiredPermission: 'ManageRoles',
  },
  {
    name: 'delete_channel',
    description: 'Supprime un SALON existant (texte, forum, annonce, voix ou conference). Demande toujours une confirmation avant suppression.',
    parameters: {
      channel: 'ID Discord (recommande pour un salon existant) ou nom du salon a supprimer (sans #). Ex: general, annonces',
    },
    requiredPermission: 'ManageChannels',
  },
  {
    name: 'delete_role',
    description: 'Supprime un ROLE existant du serveur. Demande toujours une confirmation avant suppression.',
    parameters: {
      role: 'ID Discord (recommande pour un role existant) ou nom du role a supprimer. Ex: VIP, Testeur',
    },
    requiredPermission: 'ManageRoles',
  },
  {
    name: 'archive_channel',
    description: 'Archive un SALON existant (texte, forum, annonce, voix ou conference) : le deplace dans la categorie "archivée" et le masque pour tout le monde.',
    parameters: {
      channel: 'ID Discord (recommande pour un salon existant) ou nom du salon a archiver (sans #). Ex: general, annonces',
    },
    requiredPermission: 'ManageChannels',
  },
  {
    name: 'archive_role',
    description: 'Archive (met en quarantaine) un ROLE existant : le renomme "[Archivé] <nom>", retire ses permissions et desactive hoist et mentionable.',
    parameters: {
      role: 'ID Discord (recommande pour un role existant) ou nom du role a archiver. Ex: VIP, Testeur',
    },
    requiredPermission: 'ManageRoles',
  },
  {
    name: 'create_category',
    description: 'Cree une CATEGORIE pour organiser les salons (ex: Important, Communaute, Staff, Vocal).',
    parameters: {
      name: 'Nom de la categorie (ex: Important, Staff, Vocal)',
    },
    requiredPermission: 'ManageChannels',
  },
  {
    name: 'set_channel_permissions',
    description: 'Definit les permissions d une CATEGORIE (appliquees a toute la categorie et ses salons) ou d un SALON specifique pour un role ou @everyone. Pour modifier toute une categorie, cible la CATEGORIE directement avec target_type:"category".',
    parameters: {
      channel: 'ID Discord (recommande pour un salon ou une categorie existante) ou nom de la categorie/du salon (sans #). Ex: 100000000000000010, Staff, annonces',
      target_type: '"category" pour une categorie entiere, "channel" pour un salon precis (optionnel, deduit automatiquement avec un ID)',
      role: 'ID Discord du role (recommande pour un role existant), nom du role ou "@everyone" (l ID de @everyone est aussi accepte)',
      allow: 'Permissions a autoriser (ex: ["ViewChannel", "SendMessages", "Connect"])',
      deny: 'Permissions a refuser (ex: ["SendMessages", "ViewChannel"])',
      reset: 'Permissions a reinitialiser (optionnel)',
      sync_children: 'true (defaut) pour synchroniser les salons de la categorie, false pour la categorie seule (optionnel)',
    },
    requiredPermission: 'ManageChannels',
    requiredPermissions: ['ManageChannels', 'ManageRoles'],
  },
  {
    name: 'manage_onboarding_default_channels',
    description:
      'Ajoute, retire ou definit les salons par defaut de l Onboarding (salons visibles automatiquement a l arrivee, min 7 dont 5 ecrivables par @everyone pour activer).',
    parameters: {
      action: '"add" (ajouter), "remove" (retirer) ou "set" (remplacer toute la liste)',
      channels: 'Liste d IDs Discord ou de noms de salons (ex: ["general", "reglement"])',
    },
    requiredPermission: 'ManageGuild',
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  },
  {
    name: 'upsert_onboarding_prompt',
    description:
      'Cree ou modifie une question d Onboarding / Salons et roles (titre, type, choix unique/multiple, obligatoire, presence a l accueil et liste des options).',
    parameters: {
      prompt: 'ID ou titre exact de la question existante a modifier (omettre pour creer une nouvelle question)',
      title: 'Titre de la question (max 100 caracteres)',
      type: '"multiple_choice" (choix multiple, defaut) ou "dropdown" (liste deroulante)',
      single_select: 'true pour limiter a un seul choix, false pour choix multiples (optionnel)',
      required: 'true si obligatoire a l arrivee, sinon false (optionnel)',
      in_onboarding: 'true pour poser a l arrivee + Salons et roles, false pour Salons et roles uniquement (optionnel)',
      options:
        'Liste d options : [{title (max 50, sans emoji), description (max 100, opt.), emoji (opt.), roles: [...], channels: [...]}]',
    },
    requiredPermission: 'ManageGuild',
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  },
  {
    name: 'manage_onboarding_option',
    description:
      'Ajoute, modifie ou retire une seule reponse/option dans une question Onboarding / Salons et roles existante sans reecrire toute la question.',
    parameters: {
      prompt: 'ID ou titre de la question cible',
      action: '"add" (ajouter), "update" (modifier) ou "remove" (retirer)',
      option: 'ID ou titre de l option existante (requis pour update ou remove)',
      title: 'Titre de l option (max 50 caracteres, sans emoji, requis pour add)',
      description: 'Description courte de l option (max 100 caracteres, optionnel)',
      emoji: 'Emoji Unicode ou emoji custom du serveur (optionnel)',
      roles: 'Liste d IDs ou noms de roles attribues quand l option est choisie (optionnel, interdit roles admin/mod)',
      channels: 'Liste d IDs ou noms de salons debloques quand l option est choisie (optionnel)',
    },
    requiredPermission: 'ManageGuild',
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  },
  {
    name: 'delete_onboarding_prompt',
    description:
      'Supprime une question d Onboarding / Salons et roles existante. Demande toujours une confirmation avant suppression.',
    parameters: {
      prompt: 'ID ou titre de la question a supprimer',
    },
    requiredPermission: 'ManageGuild',
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  },
  {
    name: 'configure_onboarding',
    description:
      'Active ou desactive l Onboarding du serveur et/ou change son mode (default ou advanced).',
    parameters: {
      enabled: 'true pour activer, false pour desactiver (optionnel)',
      mode: '"default" (seuils comptes sur salons par defaut) ou "advanced" (salons par defaut + questions) (optionnel)',
    },
    requiredPermission: 'ManageGuild',
    requiredPermissions: ['ManageGuild', 'ManageRoles'],
  },
  {
    name: 'configure_welcome_screen',
    description:
      'Configure l Ecran de bienvenue du serveur (activation, description max 140 car., et jusqu a 5 salons mis en avant).',
    parameters: {
      enabled: 'true pour activer, false pour desactiver (optionnel)',
      description: 'Description generale du serveur (max 140 caracteres, optionnel)',
      channels_action: '"set" (remplacer, defaut), "add" (ajouter/maj) ou "remove" (retirer) (optionnel)',
      channels:
        'Liste de salons : [{channel (ID ou nom), description (max 50 car.), emoji (opt.)}] ou liste de noms/IDs pour remove (max 5)',
    },
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'create_automod_rule',
    description:
      'Cree une regle AutoMod Discord (keyword, spam, keyword_preset, mention_spam, member_profile). Si le quota est plein, exporte la plus ancienne regle archivee en .md dans les logs puis la supprime.',
    parameters: {
      name: 'Nom de la regle (max 100 car.)',
      trigger_type: 'keyword, spam, keyword_preset, mention_spam ou member_profile',
      keywords: 'Mots-cles filtres (keyword/member_profile)',
      regex_patterns: 'Expressions regulieres Rust (max 10, keyword/member_profile)',
      presets: 'Liste parmi profanity, sexual_content, slurs (keyword_preset)',
      allow_list: 'Mots/motifs autorises par exception (opt.)',
      mention_total_limit: 'Max mentions uniques par message (1-50, mention_spam)',
      mention_raid_protection: 'true/false protection raid mentions (opt., mention_spam)',
      block_message: 'true/false bloquer le message (opt.)',
      custom_message: 'Message affiche au membre si bloque (max 150 car., opt.)',
      block_member_interaction: 'true/false bloquer profil membre (member_profile)',
      alert_channel: 'ID ou nom du salon texte/thread d alerte (opt.)',
      timeout_seconds: 'Duree exclusion en secondes 1-2419200 (keyword/mention_spam, opt.)',
      actions: 'Tableau avance [{type, channel?, duration_seconds?, custom_message?}] (opt.)',
      enabled: 'true (defaut) ou false',
      exempt_roles: 'IDs ou noms de roles exemptes (max 20, interdit @everyone, opt.)',
      exempt_channels: 'IDs ou noms de salons/categories exemptes (max 50, opt.)',
    },
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'modify_automod_rule',
    description:
      'Modifie une regle AutoMod existante (nom, activation/desarchivage, filtres, actions, exemptions). Le trigger_type ne peut pas etre change.',
    parameters: {
      rule: 'ID Discord ou nom de la regle AutoMod a modifier',
      new_name: 'Nouveau nom (max 100 car., opt.)',
      enabled: 'true pour activer/desarchiver, false pour desactiver (opt.)',
      keywords: 'Remplacer la liste keywords (opt.)',
      add_keywords: 'Ajouter des mots-cles (opt.)',
      remove_keywords: 'Retirer des mots-cles (opt.)',
      regex_patterns: 'Remplacer regex_patterns (opt.)',
      add_regex_patterns: 'Ajouter des regex (opt.)',
      remove_regex_patterns: 'Retirer des regex (opt.)',
      presets: 'Remplacer presets (keyword_preset, opt.)',
      allow_list: 'Remplacer allow_list (opt.)',
      add_allow_list: 'Ajouter a allow_list (opt.)',
      remove_allow_list: 'Retirer de allow_list (opt.)',
      mention_total_limit: 'Nouvelle limite de mentions 1-50 (mention_spam, opt.)',
      mention_raid_protection: 'true/false (mention_spam, opt.)',
      block_message: 'true/false (opt.)',
      custom_message: 'Message personnalise ou "" pour effacer (opt.)',
      block_member_interaction: 'true/false (member_profile, opt.)',
      alert_channel: 'Salon d alerte ou "" pour retirer l alerte (opt.)',
      timeout_seconds: 'Duree timeout en secondes ou 0 pour retirer (opt.)',
      actions: 'Remplacer toute la liste actions (opt.)',
      exempt_roles: 'Remplacer exempt_roles (opt.)',
      add_exempt_roles: 'Ajouter des roles exemptes (opt.)',
      remove_exempt_roles: 'Retirer des roles exemptes (opt.)',
      exempt_channels: 'Remplacer exempt_channels (opt.)',
      add_exempt_channels: 'Ajouter des salons exemptes (opt.)',
      remove_exempt_channels: 'Retirer des salons exemptes (opt.)',
    },
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'archive_automod_rule',
    description:
      'Archive une regle AutoMod : la desactive et la renomme "[Archivé] <nom>" en conservant ses filtres et actions.',
    parameters: {
      rule: 'ID Discord ou nom de la regle AutoMod a archiver',
    },
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'delete_automod_rule',
    description:
      'Supprime definitivement une regle AutoMod existante. Demande toujours une confirmation (archivage auto apres 30s sans reponse).',
    parameters: {
      rule: 'ID Discord ou nom de la regle AutoMod a supprimer',
    },
    requiredPermission: 'ManageGuild',
  },
  {
    name: 'create_event',
    description:
      'Cree un evenement planifie Discord (titre, lieu externe ou salon vocal/conference, description, debut et fin). Pour un lieu externe, end_time est obligatoire.',
    parameters: {
      title: 'Titre de l evenement (max 100 car.)',
      location: 'Lieu externe (ex: Paris, https://...) ou ID/nom d un salon vocal ou conference',
      start_time: 'Date et heure de debut (ISO 8601 ex: 2026-12-01T20:00+01:00, ou JJ/MM/AAAA HH:MM)',
      end_time: 'Date et heure de fin (obligatoire si lieu externe ; optionnel si salon vocal/conference)',
      description: 'Description de l evenement (max 1000 car., optionnel)',
      entity_type: '"external" (lieu externe), "voice" (salon vocal) ou "stage" (salon conference) (optionnel, deduit auto)',
    },
    requiredPermission: 'ManageEvents',
  },
  {
    name: 'modify_event',
    description:
      'Modifie un evenement planifie Discord existant (titre, lieu/salon, description, debut, fin).',
    parameters: {
      event: 'ID Discord (recommande) ou titre exact de l evenement a modifier',
      title: 'Nouveau titre (max 100 car., optionnel)',
      location: 'Nouveau lieu externe ou ID/nom de salon vocal/conference (optionnel)',
      description: 'Nouvelle description (max 1000 car.) ou "" pour effacer (optionnel)',
      start_time: 'Nouvelle date et heure de debut (optionnel)',
      end_time: 'Nouvelle date et heure de fin (optionnel ; "" ou null pour retirer sur vocal/conference)',
      entity_type: 'Nouveau type : "external", "voice" ou "stage" (optionnel)',
    },
    requiredPermission: 'ManageEvents',
  },
  {
    name: 'delete_event',
    description:
      'Supprime definitivement un evenement planifie Discord existant. Demande toujours une confirmation avant suppression.',
    parameters: {
      event: 'ID Discord ou titre de l evenement a supprimer',
    },
    requiredPermission: 'ManageEvents',
  },
  searchAppDirectoryTool,
];

const allTools = [
  ...readTools,
  ...actionTools.filter((t) => !readTools.some((r) => r.name === t.name)),
];

function getToolsPrompt(toolList) {
  return toolList.map((t) => {
    const params = Object.keys(t.parameters).length
      ? Object.entries(t.parameters).map(([k, v]) => k + ' (' + v + ')').join('; ')
      : 'aucun parametre';
    return '- ' + t.name + ' : ' + t.description + '\n  Parametres : ' + params;
  }).join('\n\n');
}

function getTool(name) {
  return allTools.find((t) => t.name === name);
}

module.exports = { readTools, userAppReadTools, actionTools, allTools, getToolsPrompt, getTool };
