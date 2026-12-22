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

Copier `.env.example` en `.env`. Toutes les variables sont facultatives :

| Variable | Effet |
|---|---|
| `GEMINI_API_KEY` | Active la synthèse IA en langage naturel (`POST /api/agents/ai-brief`). Sans clé, l'endpoint répond 503. |
| `EQUIPMENT_LOGS_API_URL` | URL http(s) d'une API qui renvoie des journaux (JSON, CSV ou Syslog). Sans elle, le visualiseur réutilise les journaux déjà chargés. |
| `SNMP_CONFIG` | Chemin du fichier de configuration SNMP (par défaut `config/snmp.json`). |
| `SNMP_AUTOSTART` | `1` pour démarrer la collecte SNMP au lancement du serveur. |

Le port est fixé à 3000 dans [server/config.ts](server/config.ts).

## Pipeline multi-agents

| Agent | Fichier | Rôle |
|---|---|---|
| 1. Journaux et prévision | [server/agents/logTrainingAgent.ts](server/agents/logTrainingAgent.ts) | Lit CSV, JSON ou Syslog, convertit les unités, mesure la qualité des données, entraîne une régression autorégressive du débit et calcule un score de risque par passage de messages. |
| 2. Simulation théorique | [server/agents/theoreticalSimAgent.ts](server/agents/theoreticalSimAgent.ts) | Bilan de liaison : affaiblissement en espace libre, pluie (ITU-R P.838), gaz (ITU-R P.676), Shannon-Hartley, taux d'erreur M-QAM, file M/M/1, Erlang-B. |
| 3. Détection d'anomalies | [server/agents/anomalyDetectionAgent.ts](server/agents/anomalyDetectionAgent.ts) | Compare mesuré, prédit et théorique selon des seuils réglables, puis propose des actions préventives. |
| Prédiction de pannes | [server/agents/failurePredictionAgent.ts](server/agents/failurePredictionAgent.ts) | Apprend sur l'historique des alarmes la probabilité d'une alarme majeure dans les prochaines heures, pour chaque équipement (voir plus bas). |
| Synthèse IA (option) | [server/agents/geminiAgent.ts](server/agents/geminiAgent.ts) | Rapport rédigé par Gemini à partir des résultats des trois agents. |

Les types partagés entre serveur et interface sont dans [shared/types.ts](shared/types.ts).

## Données

Au démarrage, le serveur charge [data/openrainer_lepida_fh_real.csv](data/openrainer_lepida_fh_real.csv) : 864 relevés réels de 12 liaisons FH pendant une tempête (19 août 2022, Émilie-Romagne). Source : OpenRainER-CML, Lepida S.c.p.A., DOI [10.5281/zenodo.10593848](https://doi.org/10.5281/zenodo.10593848), licence CC BY 4.0.

Ce jeu ne contient que la puissance émise et reçue, la fréquence et la distance. Le débit, le SNR, le BER et la latence en sont absents. Conséquence : l'agent 1 **ne s'entraîne pas** sur ce jeu et l'indique dans ses limitations. Pour obtenir un modèle entraîné, importez des journaux qui contiennent ces mesures, ou utilisez le jeu synthétique intégré (`POST /api/agents/run-pipeline` avec `{"useSample": true}`).

Colonnes reconnues à l'import (avec alias français et anglais) : `timestamp`, `node_id`, `tech_type`, `throughput_mbps`, `capacity_mbps`, `tx_power_dbm`, `rx_power_dbm`, `snr_db`, `ber`, `latency_ms`, `packet_loss_pct`, `jitter_ms`, `temperature_c`, `cpu_usage`, `distance_km`, `frequency_ghz`.

### Import Excel

Le bouton « Importer CSV / Excel » accepte aussi les classeurs `.xlsx`, `.xlsm`, `.xls` et `.ods` (5 Mo maximum). Chaque onglet est classé d'après ses en-têtes de colonnes :

- **mesures** : au moins une colonne de mesure (RSL, TSL, SNR, débit…). Ces lignes alimentent les trois agents ;
- **alarmes** : une colonne de sévérité et une colonne de code ou de description. Les sévérités françaises et anglaises sont normalisées, les doublons sont fusionnés, et les alarmes du type LOS, LOF ou lien coupé sont marquées « coupure de service probable » ;
- **inventaire** : constructeur, modèle, type d'élément (SMF, AMF…), sysDescr, sysObjectID ou adresse IP ;
- **format long** : une ligne par équipement, indicateur et date (colonnes nom d'indicateur + valeur). Les indicateurs qui sont des mesures radio ou transport (RSL, SNR, BER, débit…) sont regroupés en lignes de mesures pour les agents. Les autres, par exemple des compteurs de sessions, sont conservés comme **KPI bruts** (`GET /api/kpis`), sans conversion ni valeur inventée ;
- les autres onglets sont ignorés, avec la raison.

La ligne d'en-tête est cherchée dans les 10 premières lignes, donc un titre au-dessus du tableau ne gêne pas. Les dates Excel n'ont pas de fuseau horaire : elles sont lues comme des heures UTC. Les horodatages Unix (10 ou 13 chiffres) sont déjà en UTC.

Les en-têtes chinois des exports d'opérateurs (网元名称, 告警级别, 告警标题, 指标名称…) sont reconnus. Les niveaux 一级 à 四级 sont convertis en critique, majeure, mineure et avertissement, et les valeurs du type `{name=二级告警, id=2}` sont décodées. Un classeur sans mesures (alarmes, inventaire ou KPI) complète les données déjà chargées. On peut donc importer l'un après l'autre les fichiers d'un même export.

#### Jeu d'exemple : défauts d'un cœur de réseau 5G

[data/zenodo_7003755_5gc_fault/](data/zenodo_7003755_5gc_fault/) contient 3 classeurs réels : 1 000 alarmes, l'inventaire de 10 éléments de réseau et 1 020 valeurs de KPI. Ils proviennent de fonctions SMF, AMF et PCF Huawei d'un cœur de réseau 5G, en août 2022. Source : konghuaming, « data of 5GC network fault », Zenodo, [10.5281/zenodo.7003755](https://doi.org/10.5281/zenodo.7003755), licence CC BY 4.0. Fichiers non modifiés.

Ce jeu ne contient **pas** de liaison radio ni de mesure RSL, SNR ou BER. Il sert à l'import des alarmes, à la détection des équipements et aux KPI, pas aux agents radio. Ses heures d'alarme sont en heure de Chine (UTC+8) et sont lues comme UTC, alors que ses KPI sont horodatés en UTC. Il y a donc 8 h de décalage entre les deux.

### Détection automatique des équipements

Pour chaque équipement, le serveur déduit le constructeur, le modèle et la technologie, puis affiche les indices utilisés et un niveau de confiance. Les indices sont le numéro d'entreprise IANA du sysObjectID, les signatures constructeur (Huawei, Ericsson, Nokia, Ceragon, SIAE, ZTE, Aviat, Cisco, Juniper…, y compris leurs noms chinois 华为, 中兴…), la fréquence et le nom de l'équipement. Les fonctions de cœur de réseau (SMF, AMF, PCF, MME…) sont reconnues comme telles, et aucune technologie radio ne leur est attribuée. Cette détection fonctionne par **règles déterministes** et n'est pas un modèle d'apprentissage. Quand la technologie manque dans les mesures, celle qui a été détectée la complète, sauf si elle ne repose que sur le nom.

### Collecte SNMP en temps réel

Le serveur interroge les équipements en SNMP v1, v2c ou v3 à intervalle régulier, et reçoit leurs traps. Le panneau « Collecte SNMP en temps réel » de l'onglet Agent 1 démarre et arrête la collecte, et affiche l'état de chaque équipement. Démarrer la collecte remplace les données affichées. Importer un autre jeu de données l'arrête.

**Configuration.** Copiez [config/snmp.example.json](config/snmp.example.json) en `config/snmp.json`. Ce fichier contient les communautés et les clés SNMPv3 : il n'est pas versionné, et l'API ne l'expose jamais. Les équipements à interroger viennent uniquement de ce fichier, jamais d'une requête HTTP.

**Mesures relevées sur les MIB standard :**

| Mesure | Source |
|---|---|
| Identification (constructeur, technologie) | `sysDescr`, `sysObjectID`, `sysName` (SNMPv2-MIB), puis la détection automatique |
| Débit reçu et émis, capacité | Compteurs d'octets IF-MIB (64 bits `ifHCInOctets`/`ifHCOutOctets` si présents, sinon 32 bits), `ifHighSpeed`/`ifSpeed` |
| CPU | `hrProcessorLoad` (HOST-RESOURCES-MIB) |
| Température | Capteurs en degrés Celsius de l'ENTITY-SENSOR-MIB (RFC 3433) |

Le débit est calculé par différence de compteurs entre deux interrogations : le premier débit apparaît donc à la deuxième interrogation. Les compteurs 32 bits qui repassent par zéro sont corrigés, et un redémarrage (`sysUpTime` qui recule) n'est pas pris pour un pic de trafic. Par défaut, seule l'interface active la plus chargée est comptée : additionner tous les ports compterait deux fois le trafic qui traverse l'équipement. La liste `interfaces` (des ifIndex) permet de choisir les ports.

**Niveaux radio (RSL, TSL, SNR, BER…).** Ils ne sont dans aucune MIB standard : chaque constructeur les publie dans sa propre MIB. Déclarez l'OID relevé dans la MIB de votre modèle, avec un facteur d'échelle si l'équipement donne des dixièmes de dB :

```json
"metrics": { "rx_power_dbm": { "oid": "<OID de la MIB constructeur>", "scale": 0.1 } }
```

Mesures possibles : `rx_power_dbm`, `tx_power_dbm`, `snr_db`, `ber`, `temperature_c`, `frequency_ghz`, `bandwidth_mhz`, `latency_ms`, `packet_loss_pct`, `capacity_mbps`. Une mesure qui n'est pas relevée reste marquée « manquante » et n'est jamais utilisée pour entraîner l'agent 1.

**Traps.** Le récepteur écoute sur le port UDP `traps.port` et n'accepte que les communautés (`traps.communities`) et les utilisateurs SNMPv3 (`traps.users`) déclarés. Le port standard est 162. Sous Linux, il demande des droits administrateur ; sous Windows, il peut être occupé par le service « Interruption SNMP ». L'exemple utilise donc 1162 : configurez vos équipements pour envoyer leurs traps vers ce port. Les traps sont traités ainsi :

- `linkDown` devient une alarme majeure, avec coupure de service probable. Le `linkUp` de la même interface la lève ;
- `coldStart` devient une alarme majeure (redémarrage), `warmStart` et `authenticationFailure` des avertissements ;
- les traps constructeur sont enregistrés avec leur OID et le constructeur, déduit du numéro d'entreprise IANA. Leur sévérité reste « avertissement », car elle n'est pas déterminable sans la MIB du constructeur.

### Prédiction de pannes

L'onglet « Prédiction de pannes » estime, pour chaque équipement, la probabilité d'une **panne dans les H prochaines heures**. Une panne est définie comme au moins une alarme de sévérité majeure ou critique. L'horizon H se règle de 3 à 48 h, avec 24 h par défaut. Le modèle apprend à partir des alarmes importées (Excel, CSV) ou reçues par traps SNMP.

**Méthode.**
1. **Fenêtres d'observation.** L'historique est découpé en fenêtres d'une heure par équipement. Pour chaque fenêtre, 11 variables décrivent uniquement les alarmes déjà apparues, jamais les suivantes :
   - nombre d'alarmes majeures et mineures sur 1 h, 6 h et 24 h ;
   - hausse des alarmes mineures ;
   - alarmes à impact service ;
   - codes d'alarme différents ;
   - alarmes actives ;
   - heures depuis la dernière alarme majeure.
2. **Modèle.** Une régression logistique régularisée relie ces variables à l'apparition d'une panne. Elle est écrite sans bibliothèque et ses poids sont affichés : on voit ce que le modèle a appris et ce qui fait monter le risque de chaque équipement.
3. **Validation dans le temps.** Le modèle est entraîné sur les 70 % les plus anciens de l'historique et testé sur les 30 % suivants. Les fenêtres d'entraînement dont l'horizon déborde sur la période de test sont retirées.
4. **Comparaison.** La précision, le rappel, le F1 et l'AUC sont comparés à une règle naïve : « une alarme majeure récente annonce la suivante ».
5. **Modèle final.** Il est réentraîné sur tout l'historique pour calculer le risque actuel.
6. **Précautions.** Les valeurs d'entrée sont bornées à la plage vue à l'entraînement, ce qui évite les extrapolations.

**Garde-fous.**
- **Moins de 5 pannes dans l'historique :** aucune probabilité n'est affichée.
- **Moins de 5 pannes dans la période de test :** les scores sont marqués indicatifs.
- **Moins de 5 équipements touchés par une panne :** un avertissement l'indique.
- **Équipement sans aucune alarme reçue :** il est signalé comme tel.
- **Moment du calcul :** pour des données importées, le risque est calculé au moment de la dernière alarme de l'historique ; pendant la collecte SNMP, à l'heure actuelle.

**Résultat sur le jeu Zenodo (5GC), horizon 24 h.**
- **Entraînement :** du 10 au 13 août. **Test :** du 14 au 16 août, avec 19 pannes.
- **Modèle :** F1 0,54, AUC 0,69 (précision 53 %, rappel 55 %).
- **Règle naïve :** F1 0,17.
- **Horizons courts :** à 3 h et 6 h, la règle naïve fait mieux que le modèle (F1 0,29 contre 0,25 et 0,22).

Avec 7 jours d'alarmes, 7 équipements et 4 équipements seulement en panne, ces chiffres montrent que la méthode fonctionne. Ils ne prouvent pas que le modèle se généralise : il faut un historique de plusieurs mois pour conclure.

Le modèle ne voit que les alarmes, ni les mesures radio ni les KPI. Une panne qui survient sans alarme précurseur ne peut pas être anticipée.

## Limites connues

- **Score de risque « GNN »** ([server/gnnModel.ts](server/gnnModel.ts)) : il apprend sur des pseudo-étiquettes heuristiques (seuils SNR, BER, température, Rx, charge), pas sur un historique de pannes réelles. Il reproduit donc ces seuils plus qu'il ne les prédit.
- **Jeu synthétique intégré** : `useSample` charge des journaux générés par programme (`server/agents/sampleLogs.ts`), pas des mesures réelles.
- **Pas d'authentification** : CORS est ouvert et le serveur écoute sur `0.0.0.0`. L'état est global : tout client peut remplacer le jeu de données ou les seuils pour tous les autres. À n'utiliser que sur un réseau de confiance.

## Principaux endpoints

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | `/api/agents/pipeline` | État courant des trois agents |
| POST | `/api/agents/run-pipeline` | Relance le pipeline (`useSample`, `useEuropeanFh`, `horizonMinutes`, `epochs`, `theoreticalParams`) |
| POST | `/api/agents/upload-logs` | Import d'un fichier de journaux (`content`, `fileName`, `mode`) |
| POST | `/api/agents/upload-excel` | Import d'un classeur Excel (`fileName`, `contentBase64`, `horizonMinutes`, `epochs`) |
| GET | `/api/equipment` | Équipements détectés, avec les indices et le niveau de confiance |
| GET | `/api/alarms` | Alarmes importées (`node_id`, `active=1`, `limit`) |
| GET | `/api/prediction` | Risque de panne par équipement, évaluation et poids du modèle (`horizon_h`, 1 à 72, défaut 24) |
| GET | `/api/snmp/status` | État de la collecte SNMP (équipements, dernières valeurs, traps), sans aucun secret |
| POST | `/api/snmp/start` | Démarre la collecte SNMP selon `config/snmp.json` |
| POST | `/api/snmp/stop` | Arrête la collecte SNMP et le récepteur de traps |
| GET | `/api/kpis` | KPI bruts importés, résumés par série (`node_id`, `name` ; les deux ensemble renvoient les valeurs) |
| POST | `/api/agents/theoretical` | Modifie les paramètres de la simulation théorique |
| GET/POST | `/api/agents/thresholds` | Lit ou modifie les seuils de détection |
| GET | `/api/equipment-logs/stream` | Flux SSE des journaux d'équipements |
| POST | `/api/agents/ai-brief` | Synthèse Gemini |
| GET | `/health` | État des composants |

## Licence

Copyright (c) 2026 FERDI larbi. Tous droits réservés : le code est visible publiquement, mais aucune licence libre n'est accordée. Voir [LICENSE](LICENSE).

Les jeux de données tiers ne sont pas concernés et restent sous licence CC BY 4.0 :

- `data/openrainer_lepida_fh_real.csv` (Lepida S.c.p.A., OpenRainER-CML) ;
- `data/zenodo_7003755_5gc_fault/` (konghuaming, Zenodo 7003755).
