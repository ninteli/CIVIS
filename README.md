# CIVIS

[![CI](https://github.com/ninteli/CIVIS/actions/workflows/ci.yml/badge.svg)](https://github.com/ninteli/CIVIS/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)

Bot Discord d'administration de serveur propulsé par **IA locale (`llama.cpp`)** — **Gemma 3 1B** pour la conversation et **Qwen 2.5 3B** pour les actions et plans multi-étapes — avec prise en charge optionnelle de clés API externes par utilisateur (OpenAI, Gemini, Groq, OpenRouter, Mistral ou endpoint HTTPS compatible OpenAI) et interface **Discord Components V2**.

## Fonctionnalités principales

- **Conversation & lecture (`/ask`, `@CIVIS`)** : réponses contextuelles, import ciblé de paramètres du serveur directement dans `/ask` (salons, rôles, structure complète filtrée selon les droits du membre), inspection des événements planifiés, des règles AutoMod, de l'Onboarding / *Salons et rôles* et de l'Écran de bienvenue, recherche dans l'App Directory Discord.
- **Planificateur multi-étapes (`/plan`)** : génération de plans complets avec pré-validation serveur, aperçu interactif, modification, validation puis exécution en direct (création, modification, archivage et suppression de salons, catégories, rôles, permissions, événements planifiés — titre, lieu externe ou salon vocal/conférence, description, début et fin — règles AutoMod `Keyword`, `Spam`, `KeywordPreset`, `MentionSpam`, `MemberProfile` avec rotation automatique vers les logs `.md` en cas de quota atteint, configuration de l'Onboarding / *Salons et rôles* et de l'Écran de bienvenue avec contrôle strict des droits et de la hiérarchie Discord).
- **Validation publique par boutons** : délégation sécurisée lorsqu'un membre n'a pas les permissions requises, et confirmation obligatoire avant toute suppression (avec archivage automatique en cas d'expiration).
- **Suggestions proactives (`/suggestions`)** : analyse des *Audit Logs* Discord (salons, rôles, événements planifiés, Onboarding, règles AutoMod) pour proposer des suites logiques après une modification du serveur.
- **Journalisation chiffrée (`/logs`)** : envoi des actions dans un salon ou via webhook Discord (URLs chiffrées en AES-256-GCM).
- **Clés API personnelles (`/apikey`)** : panneau interactif en Discord Components V2 (sélecteurs fournisseur/modèle/`thinking_level`, saisie en modale sécurisée, test, cascade automatique Gemini vers modèles réduits, chiffrement AES-256-GCM avec bascule automatique sur l'IA locale en cas d'erreur).
- **Export & Import de configuration (`/export`, `/import`)** : export Markdown complet filtré selon les permissions du membre (incluant Onboarding, *Salons et rôles*, Écran de bienvenue et guide JSON IA intégré) et import/pré-validation de scripts JSON jusqu'à 50 étapes avec résolution prioritaire par ID Snowflake.
- **Mode Application Utilisateur (User App) & MP directs** : CIVIS est utilisable partout (MP, groupes, serveurs où le bot n'est pas installé) via `/ask` (avec analyse de fichiers `.md`/`.json`/`.txt` et option `prive` + bouton *Partager ici*), `/brouillon` (préparation hors-ligne de scripts JSON pour `/import`, avec ou sans export `.md`), `/apikey`, `/ping`, la discussion libre en message privé direct, et 3 menus contextuels clic droit sur les messages (`Demander à CIVIS…`, `Résumer / Expliquer`, `Traduire`). Les commandes serveur affichent un encart Alpha fermée (lien Discord + GitHub d'auto-hébergement) hors serveur installé.
- **Protection Anti-Nuke, salons vitaux, arrêt d'urgence et rollback (300 s)** : détection des rafales et tentatives de raid (verrouillage temporaire 10 min et alerte `#logs`), protection des salons vitaux (règles, mises à jour, ressources du Guide du serveur, marqueurs de topic), anti-escalade sur les rôles auto-attribuables de l'Onboarding, bouton d'arrêt d'urgence et annulation des actions pendant 5 minutes.

## Prérequis

- **Node.js** `>= 20.0.0`
- Un bot créé sur le [Discord Developer Portal](https://discord.com/developers/applications) :
  - Activer l'intent privilégié **Message Content Intent** (*Bot → Privileged Gateway Intents*).
  - Dans *Installation → Installation Contexts*, activer **Guild Install** (scopes `bot` + `applications.commands`) et **User Install** (scope `applications.commands`) pour le mode Application Utilisateur.
  - Inviter le bot sur vos serveurs avec les permissions nécessaires (ex. `Manage Guild`, `Manage Channels`, `Manage Roles`, `Manage Events`, `View Audit Log`, `Send Messages`, `Embed Links`, `Manage Webhooks`).
- *(Optionnel mais recommandé pour le mode local gratuit)* **`llama.cpp`** compilé (`llama-server`) et les modèles GGUF :
  - `gemma-3-1b-it-q4_k_m.gguf` (~0,8 Go) : conversation
  - `qwen2.5-3b-instruct-q4_k_m.gguf` (~2 Go) : agent / plans

## Installation

```bash
git clone https://github.com/ninteli/CIVIS.git
cd CIVIS
npm install
cp .env.example .env
```

Éditez `.env` et renseignez au minimum `DISCORD_TOKEN` (vous pouvez aussi personnaliser `SYSTEM_PROMPT`, `LLM_URL`, etc.).

### Option A — Avec IA locale (`llama.cpp`)

Téléchargez les deux modèles dans `~/models` (ou définissez `MODELS_DIR`) :

```bash
mkdir -p ~/models && cd ~/models
curl -L -o gemma-3-1b-it-q4_k_m.gguf https://huggingface.co/bartowski/google_gemma-3-1b-it-GGUF/resolve/main/google_gemma-3-1b-it-Q4_K_M.gguf
curl -L -o qwen2.5-3b-instruct-q4_k_m.gguf https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf
```

Puis lancez le routeur LLM et le bot :

```bash
./start.sh
```

`start.sh` génère automatiquement `models-preset.ini` à partir de `models-preset.ini.example` s'il n'existe pas encore.

Pour arrêter :

```bash
./stop.sh
```

### Option B — Sans serveur local (API externe uniquement)

Lancez directement le bot :

```bash
npm start
```

Les utilisateurs pourront configurer leur propre clé via `/apikey`.

### Images privées (facultatif)

La génération est désactivée par défaut. Pour autoriser certains salons, définissez
`CIVIS_IMAGE_CHANNEL_IDS` avec leurs identifiants Discord séparés par des virgules.
En message privé, seule la suppression reste disponible.

1. Dans un salon autorisé, ouvrez `/image configurer`. Choisissez OpenAI ou Deftrouter
   et saisissez la clé correspondante dans la fenêtre. Elle est chiffrée séparément
   de la clé de discussion. Une nouvelle configuration remplace la précédente.
2. Avec `/image generer`, sélectionnez le même fournisseur. Il reçoit votre description
   et peut facturer la génération. Seul le demandeur voit le résultat dans Discord.
3. Utilisez `/image oublier` pour effacer la clé image sans modifier la discussion.

Une seule génération à la fois par utilisateur, puis 30 secondes d’attente.
En cas de délai dépassé ou de pièce jointe refusée, consultez la consommation du
fournisseur avant de recommencer. CIVIS ne relance pas la requête automatiquement.

## Structure du projet

```text
CIVIS/
├── .env.example                # Modele de configuration (.env hors Git)
├── .github/workflows/ci.yml    # Integration continue (npm test)
├── CHANGELOG.md                # Historique complet des versions
├── config.js                   # Config centrale (prompt systeme, modeles locaux)
├── index.js                    # Point d'entree
├── models-preset.ini.example   # Modele de presets du routeur llama-server
├── start.sh                    # Script de demarrage (llama-server + bot)
├── stop.sh                     # Script d'arret
├── tests/                      # Suite de tests (node --test)
└── src/
    ├── version.js              # Gestion automatique des snapshots de version au demarrage
    ├── version.json            # Metadonnees de la version snapshot actuelle (genere)
    ├── discord/
    │   ├── action-logs.js      # Journal des actions (/logs : salon ou webhook chiffre)
    │   ├── apikey-panel.js     # Panneau interactif Components V2 pour /apikey
    │   ├── approvals.js        # Demandes de validation publique par boutons
    │   ├── audit-suggestions.js# Suggestions proactives a partir de l'audit log (/suggestions)
    │   ├── client.js           # Client Discord
    │   ├── commands.js         # Slash commands
    │   ├── events.js           # Gestion des messages (mention) et de l'audit log
    │   ├── format.js           # Formatage des reponses
    │   ├── plan-import.js      # Import/validation de scripts JSON externes (/import) et guide IA
    │   ├── plans.js            # Validation et execution en direct des plans multi-etapes
    │   ├── server-export.js    # Export Markdown (.md) complet et filtre du serveur (/export)
    │   ├── ui-v2.js            # Composants Discord Components V2
    │   └── user-app.js         # Mode Application Utilisateur (alpha fermee, menus clic droit, pieces jointes, partage)
    └── agent/
        ├── anti-nuke.js        # Protection anti-raid/anti-rafale et salons vitaux
        ├── automod.js          # Logique metier AutoMod Discord (filtres, actions, quotas, export)
        ├── brain.js            # Orchestration LLM + outils (modes chat / agent)
        ├── channel-types.js    # Types de salons Discord
        ├── colors.js           # Palette et resolution des couleurs de roles
        ├── debug.js            # Toggle mode debug
        ├── gemini.js           # Client natif Gemini Interactions (v1beta), retry & cascade modeles reduits
        ├── llm.js              # Client HTTP (API externe + fallback IA locale)
        ├── master-key.js       # Cle maitre de chiffrement (stockee hors de data/)
        ├── memory.js           # Memoire par salon
        ├── onboarding.js       # Logique metier Onboarding, Salons & roles et Ecran de bienvenue
        ├── permissions.js      # Controle des permissions et hierarchie Discord
        ├── planner.js          # Planification multi-etapes et pre-validation serveur
        ├── rate-limit.js       # Limitation de debit et concurrence par utilisateur
        ├── scheduled-events.js # Logique metier Evenements planifies Discord (dates, lieux, validation)
        ├── tool-executor.js    # Execution des outils sur Discord
        ├── tools.js            # Definitions des outils pour le LLM
        └── user-keys.js        # Stockage chiffre par utilisateur des cles API
```

## Commandes Discord

- `/ping` : Test basique (latence et version snapshot actuelle) — *partout (Guild + User App)*
- `/ask question:<texte> [serveur] [salon] [role] [fichier] [prive]` : Poser une question avec import optionnel de paramètres du serveur (`salons`, `roles`, `salons_roles`, `complet`, un `salon` ou un `role` précis — filtré selon vos droits), recherche App Directory, analyse de fichier `.md`/`.json`/`.txt`, option `prive` avec bouton *Partager ici* — *partout (Guild + User App)*
- `/brouillon demande:<texte> [export] [prive]` : Génère hors-ligne un script `.json` validé et prêt pour `/import` (optionnellement à partir d'un fichier `/export` `.md`) — *partout (Guild + User App)*
- `/plan demande:<texte>` : Configuration multi-étapes du serveur (aperçu, modification, validation puis exécution en direct) — *serveur uniquement*
- `/set apikey` : Panneau interactif Components V2 de configuration IA (fournisseur, clé API chiffrée saisie par modale, sélecteur de modèle, test, options Gemini `thinking_level` et cascade automatique) — *partout (Guild + User App)*
- `/set logs` : Journal des actions de CIVIS dans un salon ou via webhook (panneau interactif) — *serveur uniquement*
- `/set suggestions` : Suggestions proactives de plans après modification du serveur (désactivées par défaut, nécessitent un salon configuré) — *serveur uniquement*
- `/export [public] [guide_ia]` : Exporte en fichier Markdown (`.md`) toutes les informations accessibles du serveur (filtré selon les permissions du membre ; option `public` réservée à `ManageGuild`) + guide JSON pour IA externe — *serveur uniquement*
- `/import [fichier] [json]` : Importe et pré-valide un script JSON de modifications (jusqu'à 50 étapes, généré par Gemini, `/brouillon` ou une autre IA) avec aperçu interactif par boutons et exécution en direct — *serveur uniquement*
- `/debugmod` : Active/désactive le mode debug — *serveur uniquement*
- **Clic droit sur un message → Applications** : `Demander à CIVIS…` (modale), `Résumer / Expliquer`, `Traduire` (réponses éphémères avec bouton *Partager ici*) — *partout (Guild + User App)*
- `@CIVIS <message>` : Conversation par mention sur serveur (seule la vraie mention `@` déclenche le bot)
- **Message privé direct (`BotDM`)** : Discussion libre et analyse de fichiers joints `.md`/`.json`/`.txt` directement en MP sans `@mention`

## Gestion des modèles locaux

- Par défaut, `--models-max 1` garde un seul modèle en RAM à la fois (~6 Go de RAM). Alterner conversation et action provoque un rechargement de modèle (quelques secondes). Avec plus de RAM, passez `MODELS_MAX=2 ./start.sh` pour supprimer cette latence.

## Sécurité et clé maître de chiffrement

La clé maître qui chiffre `data/user-keys.json` et les webhooks de `data/guild-logs.json` (AES-256-GCM authentifié avec AAD) est stockée **hors du dossier `data/`**, afin qu'une sauvegarde ou fuite de `data/` ne suffise pas à déchiffrer les secrets.

Le serveur `llama-server` local est également protégé par `LLM_API_KEY` (`LLAMA_API_KEY`), généré automatiquement en mémoire par `start.sh` s'il est absent de `.env` (définissez `LLM_API_KEY` dans `.env` si vous lancez `npm start` séparément). Les requêtes vers le modèle local passent par un timeout strict et une file d'attente bornée.

Ordre de résolution de la clé maître :
1. Variable d'environnement `KEY_ENCRYPTION_SECRET` (dérivée par `scrypt`) : recommandé en déploiement serveur / systemd.
2. Fichier pointé par `CIVIS_MASTER_KEY_FILE`.
3. Par défaut : `~/.config/civis/master.key` (dossier `0700`, fichier `0600`, créé automatiquement).

Consultez [SECURITY.md](SECURITY.md) pour signaler une vulnérabilité.

## Tests

```bash
npm test
```

## Versioning automatique (Snapshots) & Changelog

À chaque redémarrage (`index.js` ou `npm run snapshot`), CIVIS calcule l'empreinte SHA-256 du code source (`src/`, fichiers `.js`/`.sh` racine et `package.json` hors champ `version`). En cas de modification, il incrémente automatiquement la version au format `<base>-snapshot.YYYYMMDD.<N>` dans `package.json` et `src/version.json`, puis l'affiche en statut Discord personnalisé (`CIVIS - v<version>`).

Consultez [CHANGELOG.md](CHANGELOG.md) pour l'historique détaillé des versions et [ROADMAP.md](ROADMAP.md) pour la feuille de route des prochaines versions (`v1.3.0` / `v1.4.0`).

## Contribuer

Les contributions sont les bienvenues ! Consultez [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

Distribué sous licence [MIT](LICENSE) — © 2026 Ninteli pour Furcitivas.
