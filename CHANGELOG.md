# Changelog

Toutes les modifications notables de **CIVIS** sont documentées dans ce fichier.

Le format s'inspire de [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) et le projet suit le [Gestionnaire de version sémantique (SemVer)](https://semver.org/lang/fr/) (avec snapshots automatiques `<base>-snapshot.YYYYMMDD.<N>` entre les versions stables).

## [1.2.0] - 2026-12-12

### Ajouté

- **Mode Application Utilisateur (User App) & Messages privés directs** (`src/discord/user-app.js`, `src/discord/client.js`, `src/discord/events.js`) :
  - Prise en charge complète des contextes `GuildInstall` et `UserInstall` (`Guild`, `BotDM`, `PrivateChannel`).
  - Nouvelle commande `/brouillon demande:<texte> [export] [prive]` pour générer hors-ligne un script `.json` validé et prêt pour `/import` (optionnellement à partir d'un fichier `/export` `.md`).
  - Nouvelles options sur `/ask` : analyse de pièce jointe (`fichier` : `.md`, `.json`, `.txt`) et réponse éphémère (`prive`) accompagnée d'un bouton **Partager ici**.
  - 3 menus contextuels clic droit sur les messages : `Demander à CIVIS…` (modale), `Résumer / Expliquer` et `Traduire`.
  - Discussion libre et analyse de fichiers joints directement en message privé (`BotDM`) sans `@mention`.
  - Encart *Alpha fermée* affiché lorsque des commandes serveur sont invoquées hors serveur installé (liens configurables via `CLOSED_ALPHA_INVITE_URL` et `GITHUB_REPO_URL`).
- **Gestion complète d'AutoMod Discord** (`src/agent/automod.js`, `src/agent/tools.js`, `src/agent/tool-executor.js`, `src/agent/planner.js`) :
  - Nouveaux outils : `list_automod_rules`, `create_automod_rule`, `modify_automod_rule`, `archive_automod_rule` et `delete_automod_rule`.
  - Prise en charge des 5 déclencheurs (`Keyword`, `Spam`, `KeywordPreset`, `MentionSpam`, `MemberProfile`), de leurs filtres, regex, listes d'autorisation, exemptions et actions (`block_message`, `send_alert_message`, `timeout`, `block_member_interaction`).
  - Validation stricte des limites et quotas Discord (6/1/1/1/1) et rotation automatique : en cas de quota plein à la création, la règle archivée la plus ancienne est exportée en `.md` dans `#logs` (`logAutoModRuleArchiveExport`) avant suppression.
- **Gestion de l'Onboarding (*Salons et rôles*) et de l'Écran de bienvenue** (`src/agent/onboarding.js`, `src/agent/tools.js`, `src/agent/tool-executor.js`, `src/agent/planner.js`) :
  - Nouveaux outils de lecture : `get_onboarding` (avec diagnostic de conformité) et `get_welcome_screen`.
  - Nouveaux outils d'action : `manage_onboarding_default_channels`, `upsert_onboarding_prompt`, `manage_onboarding_option`, `delete_onboarding_prompt`, `configure_onboarding` et `configure_welcome_screen`.
  - Contrôle des prérequis Discord (minimum 7 salons par défaut dont 5 où `@everyone` peut écrire) et anti-escalade empêchant l'auto-attribution de rôles critiques ou élevés.
- **Gestion des Événements planifiés Discord** (`src/agent/scheduled-events.js`, `src/agent/tools.js`, `src/agent/tool-executor.js`, `src/agent/planner.js`) :
  - Nouveaux outils : `list_events`, `create_event`, `modify_event` et `delete_event`.
  - Support des salons vocaux, salons de conférence (*Stage*) et lieux externes, parsing et validation des dates/fuseaux ISO 8601, et prise en charge des permissions `ManageEvents` / `CreateEvents` (`src/agent/permissions.js`).
- **Client natif Gemini Interactions API (`v1beta`), cascade et suivi d'usage** (`src/agent/gemini.js`, `src/agent/api-usage.js`, `src/agent/user-keys.js`) :
  - Appels natifs vers l'API Gemini Interactions avec configuration du niveau de réflexion (`thinking_level` : `auto`, `minimal`, `low`, `medium`, `high`).
  - Retry automatique avec backoff, cooldown par modèle et cascade automatique (jusqu'à 3 niveaux) vers des modèles réduits en cas de surcharge ou de quota atteint.
  - Suivi local de l'utilisation API par utilisateur (RPM et compteurs quotidiens dans `data/api-usage.json`).
- **Panneaux interactifs Discord Components V2 pour `/set`** (`src/discord/apikey-panel.js`, `src/discord/logs-panel.js`, `src/discord/suggestions-panel.js`) :
  - Interfaces interactives complètes avec sélecteurs (fournisseur, modèle, `thinking_level`, salon cible, délai de cooldown), saisie par modales sécurisées (clé API, URL webhook, modèle/cooldown personnalisé) et boutons de test, activation et suppression.
- **Export Markdown, guide JSON IA et suggestions proactives enrichis** (`src/discord/server-export.js`, `src/discord/plan-import.js`, `src/discord/audit-suggestions.js`) :
  - Inclusion des règles AutoMod, de l'Onboarding / *Salons et rôles*, de l'Écran de bienvenue et des Événements planifiés dans `/export` et dans le guide JSON IA.
  - Détection proactive dans les *Audit Logs* pour les événements planifiés, les modifications d'Onboarding et les règles AutoMod.
- **Tests** : ajout de 10 nouvelles suites de tests (`api-usage`, `apikey-panel`, `automod`, `gemini-cascade`, `logs-panel`, `onboarding`, `scheduled-events`, `security-prepublish`, `suggestions-panel`, `user-app`), portant la suite à 23 fichiers de tests.

### Modifié

- **Regroupement des commandes de configuration sous `/set`** (`src/discord/commands.js`) :
  - Les commandes `/apikey`, `/logs` et `/suggestions` deviennent les sous-commandes `/set apikey`, `/set logs` et `/set suggestions` ouvrant les panneaux interactifs Components V2.
- **Orchestration IA & planification** (`src/agent/brain.js`, `src/agent/planner.js`, `src/discord/plans.js`) :
  - Détection d'intentions dédiée pour l'Onboarding, AutoMod et les Événements planifiés, et adaptation du prompt système en mode hors-serveur (`hasGuild: false`).
  - Limite de 10 révisions par plan (`MAX_PLAN_REVISIONS`) avec limitation de débit sur la modale de modification.
- **Intégration continue & dépendances** (`.github/workflows/ci.yml`, `package.json`) :
  - Ajout de Node.js 24 dans la matrice CI (`20`, `22`, `24`) et exécution de `npm audit --audit-level=high`.
  - Ajout de la dépendance `undici` (`^6.29.2`).

### Sécurité

- **Anti-SSRF *fail-closed* & lecture bornée** (`src/agent/llm.js`, `src/discord/plan-import.js`, `SECURITY.md`) :
  - DNS pinning strict en mode *fail-closed* via `undici` pour les endpoints HTTPS personnalisés compatibles OpenAI.
  - Lecture par flux avec limite stricte d'octets (`readResponseTextWithLimit`) pour les réponses LLM et les pièces jointes importées.
- **Confidentialité des réponses et de la mémoire** (`src/agent/brain.js`, `src/discord/commands.js`, `src/discord/events.js`) :
  - Toute consultation d'informations restreintes sur un serveur (salons privés, règles AutoMod, etc.) via `/ask` ou `@CIVIS` bascule automatiquement en réponse éphémère (ou message privé) et n'est jamais enregistrée dans la mémoire partagée du salon.
- **Résilience et protection `llama-server`** (`src/agent/llm.js`, `start.sh`, `.env.example`) :
  - Timeout strict et file d'attente bornée contre la saturation du serveur local (`LLM_LOCAL_TIMEOUT_MS`, `LLM_LOCAL_MAX_CONCURRENT`, `LLM_LOCAL_MAX_QUEUE`, `LLM_LOCAL_QUEUE_WAIT_MS`).
  - Passage de la clé locale via la variable d'environnement `LLAMA_API_KEY` (au lieu de l'argument `--api-key` visible dans `ps`), passage de l'en-tête `curl` via `-K <(...)` et restriction des permissions de `llama-server.log` à `600`.
- **Anti-Nuke, auto-archivage et durcissement applicatif** (`src/agent/anti-nuke.js`, `src/discord/approvals.js`, `src/agent/colors.js`, `src/agent/api-usage.js`) :
  - Revérification complète des permissions et garde-fous avant auto-archivage automatique (`authorizeAutoArchive`).
  - Détection anti-escalade sur les rôles Onboarding et les exemptions AutoMod (interdiction d'exempter `@everyone`).
  - Protection contre la pollution de prototype sur la résolution de couleurs nommées et le stockage des compteurs d'usage API.

---

## [1.1.0] - 2026-11-28

### Ajouté

- **Export Markdown filtré (`/export`)** (`src/discord/server-export.js`) :
  - Export complet de la structure accessible du serveur (filtré selon les permissions du membre ; option `public` réservée à `ManageGuild`).
  - Guide JSON intégré (`guide_ia`) pour préparer des plans avec une IA externe.
- **Import et pré-validation de plans JSON (`/import`)** (`src/discord/plan-import.js`, `src/discord/plans.js`) :
  - Import par pièce jointe ou texte JSON jusqu'à 50 étapes, avec pré-validation serveur, résolution prioritaire par ID Snowflake, aperçu interactif par boutons et exécution en direct.
  - Planification locale en 2 passes (`gemma3:1B` → `qwen2.5:3B`) dans `src/agent/planner.js`.
- **Protection Anti-Nuke, arrêt d'urgence et rollback** (`src/agent/anti-nuke.js`, `src/discord/plans.js`, `src/discord/action-logs.js`) :
  - Protection des salons vitaux (règles, mises à jour, ressources du Guide du serveur, marqueurs de topic).
  - Détection anti-raid et anti-rafale pour les non-propriétaires avec verrouillage temporaire (10 min) et alerte dans `#logs`.
  - Bouton d'arrêt d'urgence pendant l'exécution d'un plan et retour en arrière (*rollback*) disponible pendant 300 s.
- **Versioning automatique par snapshots** (`src/version.js`, `src/version.json`, `index.js`, `package.json`) :
  - Calcul d'empreinte SHA-256 du code source au démarrage (`npm run snapshot`), incrémentation automatique `<base>-snapshot.YYYYMMDD.<N>` et affichage en statut personnalisé Discord (`v<version>`).
- **Tests** : ajout des suites `tests/anti-nuke.test.js`, `tests/plan-import.test.js`, `tests/server-export.test.js` et `tests/version.test.js`.

### Modifié

- Amélioration du planificateur (`src/agent/planner.js`), de l'exécuteur d'outils (`src/agent/tool-executor.js`), des validations (`src/discord/approvals.js`), des composants Components V2 (`src/discord/ui-v2.js`) et des scripts `start.sh` / `stop.sh`.
- Mise à jour de `README.md`, `SECURITY.md` et `.env.example`.

### Sécurité

- **Durcissement sécurité (H1–H5, M1–M5, L3)** :
  - Chiffrement **AES-256-GCM lié par AAD** (*Associated Authenticated Data*) pour les clés API et URLs de webhooks (`src/agent/user-keys.js`, `src/discord/action-logs.js`).
  - Protection anti-SSRF étendue (HTTPS obligatoire, `BlockList` IPv4/IPv6 privés/spéciaux, blocage des redirections HTTP et limite de taille des réponses).
  - Authentification du routeur `llama-server` local via `LLM_API_KEY` généré automatiquement et arrêt ciblé via fichiers PID (`.llama-server.pid`, `.civis-bot.pid`).
  - Suggestions proactives désactivées par défaut tant qu'aucun salon dédié n'est configuré, et bornage de la mémoire par salon (`src/agent/memory.js`).

---

## [1.0.0] - 2026-11-25

### Ajouté

- **Première version publique de CIVIS** :
  - Architecture hybride IA locale (`llama.cpp` : **Gemma 3 1B** pour la conversation, **Qwen 2.5 3B** pour les actions et plans) et clés API externes par utilisateur (OpenAI, Gemini, Groq, OpenRouter, Mistral ou endpoint HTTPS compatible OpenAI) avec bascule automatique sur l'IA locale en cas d'erreur (`src/agent/llm.js`, `src/agent/brain.js`).
  - **Commandes & interactions Discord** (`src/discord/commands.js`, `src/discord/events.js`, `src/discord/ui-v2.js`) : `/ping`, `/ask`, `/agent`, `/plan`, `/apikey`, `/logs`, `/suggestions`, `/debugmod` et mention `@CIVIS`, avec rendu **Discord Components V2**.
  - **Administration de serveur** (`src/agent/tools.js`, `src/agent/tool-executor.js`, `src/agent/channel-types.js`, `src/agent/colors.js`) : création, modification, archivage et suppression de salons, catégories, rôles et permissions, plus recherche dans l'App Directory Discord.
  - **Planificateur multi-étapes & validation publique** (`src/agent/planner.js`, `src/discord/plans.js`, `src/discord/approvals.js`) : pré-validation serveur, aperçu et modification interactifs, délégation par boutons et confirmation obligatoire avant toute suppression (avec auto-archivage à l'expiration).
  - **Suggestions proactives & journalisation chiffrée** (`src/discord/audit-suggestions.js`, `src/discord/action-logs.js`) : surveillance des *Audit Logs* Discord et envoi des journaux dans un salon ou via webhook chiffré.
  - **Sécurité de base & opérations** (`src/agent/master-key.js`, `src/agent/permissions.js`, `src/agent/rate-limit.js`, `start.sh`, `stop.sh`, `.github/workflows/ci.yml`) : clé maître stockée hors de `data/`, contrôle strict des permissions et de la hiérarchie Discord, limitation de débit par utilisateur, scripts de démarrage/arrêt et suite de tests initiale (`node --test`).

[1.2.0]: https://github.com/ninteli/CIVIS/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/ninteli/CIVIS/compare/edbd779...v1.1.0
[1.0.0]: https://github.com/ninteli/CIVIS/releases/tag/v1.0.0
