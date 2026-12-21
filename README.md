# Telecom Predictive Simulation System

Plateforme web multi-agents pour la maintenance préventive de liaisons télécoms : faisceaux hertziens (FH), fibre DWDM, 5G NR et mmWave. Elle lit des journaux d'équipements, les compare à un bilan de liaison théorique et classe chaque liaison en **normal**, **risque** ou **critique**, avec des actions préventives.

Stack : TypeScript, serveur Express 5, interface React 19 + Vite + Tailwind.

## Démarrage rapide

Prérequis : Node.js 20 ou plus récent.

```bash
npm install
npm run dev        # serveur + interface sur http://localhost:3000
```

Autres commandes :

```bash
npm test           # tests des agents (node:test via tsx)
npm run lint       # vérification des types (tsc --noEmit)
npm run build      # build de l'interface (dist/) et du serveur (dist-server/)
NODE_ENV=production npm start   # sert le build de production
```

## Configuration

Copier `.env.example` en `.env`. Les deux variables sont facultatives :

| Variable | Effet |
|---|---|
| `GEMINI_API_KEY` | Active la synthèse IA en langage naturel (`POST /api/agents/ai-brief`). Sans clé, l'endpoint répond 503. |
| `EQUIPMENT_LOGS_API_URL` | URL http(s) d'une API qui renvoie des journaux (JSON, CSV ou Syslog). Sans elle, le visualiseur réutilise les journaux déjà chargés. |

Le port est fixé à 3000 dans [server/config.ts](server/config.ts).

## Pipeline multi-agents

| Agent | Fichier | Rôle |
|---|---|---|
| 1. Journaux et prévision | [server/agents/logTrainingAgent.ts](server/agents/logTrainingAgent.ts) | Lit CSV, JSON ou Syslog, convertit les unités, mesure la qualité des données, entraîne une régression autorégressive du débit et calcule un score de risque par passage de messages. |
| 2. Simulation théorique | [server/agents/theoreticalSimAgent.ts](server/agents/theoreticalSimAgent.ts) | Bilan de liaison : affaiblissement en espace libre, pluie (ITU-R P.838), gaz (ITU-R P.676), Shannon-Hartley, taux d'erreur M-QAM, file M/M/1, Erlang-B. |
| 3. Détection d'anomalies | [server/agents/anomalyDetectionAgent.ts](server/agents/anomalyDetectionAgent.ts) | Compare mesuré, prédit et théorique selon des seuils réglables, puis propose des actions préventives. |
| Synthèse IA (option) | [server/agents/geminiAgent.ts](server/agents/geminiAgent.ts) | Rapport rédigé par Gemini à partir des résultats des trois agents. |

Les types partagés entre serveur et interface sont dans [shared/types.ts](shared/types.ts).

## Données

Au démarrage, le serveur charge [data/openrainer_lepida_fh_real.csv](data/openrainer_lepida_fh_real.csv) : 864 relevés réels de 12 liaisons FH pendant une tempête (19 août 2022, Émilie-Romagne). Source : OpenRainER-CML, Lepida S.c.p.A., DOI [10.5281/zenodo.10593848](https://doi.org/10.5281/zenodo.10593848), licence CC BY 4.0.

Ce jeu ne contient que la puissance émise et reçue, la fréquence et la distance. Le débit, le SNR, le BER et la latence en sont absents. Conséquence : l'agent 1 **ne s'entraîne pas** sur ce jeu et l'indique dans ses limitations. Pour obtenir un modèle entraîné, importez des journaux qui contiennent ces mesures, ou utilisez le jeu synthétique intégré (`POST /api/agents/run-pipeline` avec `{"useSample": true}`).

Colonnes reconnues à l'import (avec alias français et anglais) : `timestamp`, `node_id`, `tech_type`, `throughput_mbps`, `capacity_mbps`, `tx_power_dbm`, `rx_power_dbm`, `snr_db`, `ber`, `latency_ms`, `packet_loss_pct`, `jitter_ms`, `temperature_c`, `cpu_usage`, `distance_km`, `frequency_ghz`.

## Limites connues

- **Score de risque « GNN »** ([server/gnnModel.ts](server/gnnModel.ts)) : il apprend sur des pseudo-étiquettes heuristiques (seuils SNR, BER, température, charge), pas sur un historique de pannes réelles. Ses entrées ne sont pas normalisées.
- **Données simulées** : `/api/live-tick` tire des valeurs aléatoires sur une topologie synthétique ; `/predict/traffic` renvoie une courbe sinusoïdale bruitée, sans modèle de prévision, avec une marge fixe de ±10 % en guise d'intervalle de confiance. Aucun des deux ne produit de mesures réelles. Les deux le signalent dans leur réponse (`"data_origin": "simulated"` et un champ `notice`) et dans l'en-tête `X-Data-Origin: simulated`. Les valeurs de `/api/live-tick` ne sont renvoyées que dans sa propre réponse : elles ne modifient pas l'état lu par `/nodes`, `/recommend` ou `/api/simulation/latest`.
- **Pas d'authentification** : CORS est ouvert et le serveur écoute sur `0.0.0.0`. L'état est global : tout client peut remplacer le jeu de données ou les seuils pour tous les autres. À n'utiliser que sur un réseau de confiance.

## Principaux endpoints

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | `/api/agents/pipeline` | État courant des trois agents |
| POST | `/api/agents/run-pipeline` | Relance le pipeline (`useSample`, `useEuropeanFh`, `horizonMinutes`, `epochs`, `theoreticalParams`) |
| POST | `/api/agents/upload-logs` | Import d'un fichier de journaux (`content`, `fileName`, `mode`) |
| POST | `/api/agents/theoretical` | Modifie les paramètres de la simulation théorique |
| GET/POST | `/api/agents/thresholds` | Lit ou modifie les seuils de détection |
| GET | `/api/equipment-logs/stream` | Flux SSE des journaux d'équipements |
| POST | `/api/agents/ai-brief` | Synthèse Gemini |
| GET | `/health` | État des composants |

## Licence

Copyright (c) 2026 FERDI larbi. Tous droits réservés : le code est visible publiquement, mais aucune licence libre n'est accordée. Voir [LICENSE](LICENSE).

Le fichier `data/openrainer_lepida_fh_real.csv` n'est pas concerné : il reste sous licence CC BY 4.0 (Lepida S.c.p.A., OpenRainER-CML).
