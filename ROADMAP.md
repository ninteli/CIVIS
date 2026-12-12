# Feuille de route CIVIS (Roadmap)

Ce document présente les prochaines évolutions planifiées pour **CIVIS**, réparties entre la **v1.3.0** (expérience `/ask`, identité serveur et nouveaux outils IA) et la **v1.4.0** (agents personnalisés, automatismes et intégration MCP).

> Pour l'historique des versions déjà publiées, consultez [CHANGELOG.md](CHANGELOG.md).

---

## Milestone `v1.3.0` — Expérience `/ask`, identité serveur & outils IA

Objectif : enrichir `/ask` pour en faire le point d'entrée principal (en remplaçant `/agent`), permettre la personnalisation du bot par serveur, et intégrer de nouveaux outils IA (détection Pangram et génération d'images).

### 1. Statut Discord `CIVIS - v1.3.0` (avec suffixe snapshot)
- [x] Mettre à jour le formatage du statut dans `src/version.js` (`formatStatusText`) pour afficher `CIVIS - v<version>` tout en conservant le suffixe `-snapshot.YYYYMMDD.<N>`.
- [x] Passer la version de base à `1.3.0` lors de la sortie de la version.
- [x] Mettre à jour les tests unitaires de versioning.

### 2. Suppression de la commande `/agent`
- [x] Retirer la slash command `/agent` de `src/discord/commands.js` et de la documentation (`README.md`).
- [x] Recentrer les actions serveur sur `/plan` et le nouveau bouton **Préparer le plan** depuis `/ask`.
- [x] Nettoyer le code mort lié uniquement à `/agent` tout en préservant les modules partagés (`brain.js`, `tools.js`, `approvals.js`, `planner.js`) et adapter la suite de tests.

### 3. Import de paramètres serveur dans `/ask`
- [x] Permettre d'importer des éléments du serveur directement dans `/ask` (salons, rôles, contexte serveur) afin de les faire analyser par l'IA.
- [x] Réutiliser le filtrage strict par permissions de `src/discord/server-export.js` afin qu'un membre ne puisse jamais exposer des salons ou rôles auxquels il n'a pas accès.
- [x] Gérer la troncature / budget de contexte pour rester compatible avec l'IA locale (Gemma 3 1B) comme avec les APIs externes.

### 4. Boutons interactifs dans `/ask` (*Répondre*, *Régénérer*, *Préparer le plan*)
- [ ] Ajouter une barre de boutons Components V2 sous les réponses `/ask` :
  - **Répondre** : ouvre une modale de suivi liée au contexte de la réponse.
  - **Régénérer** : relance la génération à partir de la même requête/contexte et met à jour le message.
  - **Préparer le plan** : transmet la question et la réponse au planificateur (`planner.js`, ou `/brouillon` hors serveur) pour générer directement un plan validable.
- [ ] Gérer le stockage temporaire en mémoire avec expiration (TTL) et la vérification d'auteur de l'interaction.

### 5. Personnalisation du bot par serveur (nom, avatar, bio)
- [x] Ajouter un panneau de configuration serveur (réservé aux administrateurs `ManageGuild`, ex. via `/set profil`) utilisant l'API Discord `PATCH /guilds/{guild.id}/members/@me` (`guild.members.editMe`).
- [x] Permettre de modifier/réinitialiser le **surnom**, l'**avatar** et la **bio** du bot indépendamment sur chaque serveur.
- [x] Valider le format/poids des images et gérer proprement les rate-limits Discord.

### 6. Intégration de Pangram (détection de texte généré par IA)
- [ ] Intégrer l'API REST Pangram Labs (`https://text.external-api.pangram.com`, flux asynchrone `POST /task` + `GET /task/{task_id}`).
- [ ] Gérer le stockage chiffré (AES-256-GCM) de la clé API Pangram.
- [ ] Exposer l'analyse sur Discord (commande dédiée et/ou menu contextuel clic droit sur un message) avec restitution claire du score (`fraction_ai`, `fraction_ai_assisted`, `headline`, `prediction`).

### 7. Clé API pour la génération d'images
- [ ] Étendre le système de clés chiffrées (`user-keys.js` / `apikey-panel.js`) pour configurer une clé API et un fournisseur dédiés à la génération d'images.
- [ ] Ajouter la commande de génération d'images avec gestion du rate-limiting, des erreurs fournisseur et de la modération / restriction par salon.

### 8. Prompt système par serveur (dans le panneau `/set profil`)
- [ ] Ajouter la gestion du **prompt système** directement dans le menu de personnalisation serveur (`/set profil`, réservé aux administrateurs `ManageGuild`) afin de configurer le comportement appliqué à `/ask` et `/plan`.
- [ ] Prévoir une modale d'édition, un aperçu de la configuration active, une réinitialisation vers le prompt par défaut et des garde-fous pour préserver les règles de sécurité/outil de CIVIS.

---

## Milestone `v1.4.0` — Agents personnalisés, automatismes & MCP

Objectif : ouvrir CIVIS à des assistants spécialisés configurables par serveur et à des automatisations extensibles via le protocole MCP.

### 9. Petits agents personnalisés (max 5 par serveur)
- [ ] Permettre aux administrateurs d'un serveur de créer, éditer et supprimer jusqu'à **5 agents personnalisés** par serveur.
- [ ] Paramètres configurables par agent :
  - Nom & description
  - Rôle / prompt système personnalisé
  - Température (bornée, ex. `0.0` à `2.0`)
  - Fournisseur & modèle IA
  - Clé API dédiée (stockée chiffrée en AES-256-GCM via `master-key.js`, jamais réaffichée en clair)
- [ ] Permettre d'invoquer un agent configuré directement depuis Discord (ex. sélecteur/option dans `/ask` ou salon dédié).

### 10. Automatismes par serveur & intégration serveur MCP
- [ ] Concevoir un moteur d'automatismes par serveur (déclencheurs Discord / événements / planification -> exécution d'actions CIVIS avec garde-fous anti-boucle et anti-spam).
- [ ] Intégrer un client **MCP (Model Context Protocol)** en Node.js pour connecter des serveurs MCP distants (transport HTTP / Streamable HTTP / SSE uniquement, pas de `stdio` arbitraire sur l'hôte).
- [ ] Sécuriser strictement les connexions MCP : protection anti-SSRF (réutilisation des règles de `user-keys.js`), chiffrement des tokens d'authentification, timeouts stricts et validation des outils exposés.

### 11. Veille modération IA (détection de troubles sur le long terme)
- [ ] Mettre en place une analyse périodique (opt-in par serveur, désactivée par défaut) ciblant un échantillon de membres actifs et/ou présentant des signaux faibles (messages récents, suppressions, timeouts, nouveaux arrivants) plutôt qu'un tirage purement aléatoire.
- [ ] Combiner l'analyse de courtes fenêtres de conversation (avec contexte avant/après) et les informations de profil accessibles au bot (pseudo, surnom, avatar, âge du compte, date d'arrivée, rôles).
- [ ] **Alerte uniquement, aucune sanction automatique** : envoyer un rapport discret aux modérateurs (via `#logs` ou salon staff dédié) avec les liens directs vers les messages concernés lorsqu'un comportement problématique récurrent est détecté.

### 12. Starboard 2.0 (valorisation intelligente des échanges)
- [ ] Détecter les messages marquants en combinant signaux d'engagement (réactions variées, nombre de réponses directes, ouverture de fil) et évaluation IA de l'intérêt / pertinence du contenu.
- [ ] Filtrer par IA les faux positifs liés aux conflits ou dramas (éviter de mettre en avant une dispute générant beaucoup de réponses).
- [ ] Dupliquer les messages retenus dans un salon dédié (Components V2 / embed avec auteur, contexte éventuel et lien direct vers le message original), avec exclusion des salons sensibles/privés, anti-doublon et cooldown.

### 13. Archivage hebdomadaire des salons inutilisés
- [ ] Analyser chaque semaine l'activité des salons du serveur (hors salons vitaux protégés et exclusions configurées).
- [ ] Proposer aux administrateurs une liste des salons inactifs avec validation par boutons (archiver / ignorer / exclure durablement) avant toute action.

### 14. Anti-spam graduel sans IA (automatique ou JSON)
- [ ] Mettre en place une détection algorithmique (sans IA) des volumes inhabituels de messages ou rafales, avec réponse graduelle (avertissement, ralentissement/slowmode temporaire, timeout progressif, alerte `#logs`).
- [ ] Permettre deux modes de configuration par serveur : un réglage **automatique** (seuils adaptatifs par défaut) ou un réglage personnalisé au format **JSON**.

### 15. Propositions d'événements liés à la date
- [ ] Suggérer automatiquement aux administrateurs des idées d'événements Discord en fonction de la date (saisons, jours fériés, temps forts du calendrier) avec création assistée via `/plan` ou validation rapide.
- [ ] Permettre aux administrateurs de définir un **prompt système dédié** afin de personnaliser le style, les thèmes et les contraintes des événements proposés pour leur serveur.
