# Supervision Intelligente du Réseau Radio

Plateforme web de supervision et de maintenance préventive des **systèmes radio** :

- **faisceaux hertziens** : FH de 6 à 50 GHz, et mmWave / E-band de 50 à 100 GHz ;
- **réseau d'accès radio** : stations de base 2G (GSM), 3G (UMTS), 4G (LTE) et 5G (NR).

Elle lit les mesures et les alarmes des équipements (import Excel ou CSV, collecte SNMP). Elle les compare à un bilan de liaison théorique et classe chaque équipement en **normal**, **risque** ou **critique**, avec des actions préventives. Elle estime aussi le risque de panne à quelques heures.

Le **superviseur radio** réunit ces analyses pour l'équipe Télécom. Il détecte les dégradations avant la panne, les cellules et liaisons qui vont saturer et le brouillage entre sites voisins. Il donne les causes probables avec leurs preuves, propose des actions correctives et classe les interventions par priorité (voir « Superviseur radio »). L'**optimisation de la QoS** propose ensuite des réglages de modulation, de puissance, de beamforming et de ressources radio, que l'équipe valide ou rejette (voir « Optimisation de la QoS »). L'**économie d'énergie** propose la mise en veille des cellules peu chargées, avec un gain estimé (voir « Économie d'énergie »). Le volet **sécurité** détecte les intrusions, les comportements suspects et le brouillage, et propose des réponses graduées (voir « Sécurité »).

Les équipements hors de ce périmètre sont reconnus et listés comme « hors périmètre », mais exclus des analyses : cœur de réseau (MME, SMF, AMF…), transport optique (fibre, DWDM, SDH) et routeurs IP.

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
| `SYSLOG_CONFIG` | Chemin du fichier de configuration syslog (par défaut `config/syslog.json`). |
| `SYSLOG_AUTOSTART` | `1` pour démarrer la réception syslog au lancement du serveur. |
| `DECISIONS_FILE` | Fichier où sont enregistrées les décisions de l'équipe (par défaut `data/decisions.json`). |

Le port est fixé à 3000 dans [server/config.ts](server/config.ts).

## Pipeline multi-agents

| Agent | Fichier | Rôle |
|---|---|---|
| 1. Journaux et prévision | [server/agents/logTrainingAgent.ts](server/agents/logTrainingAgent.ts) | Lit CSV, JSON ou Syslog, convertit les unités, mesure la qualité des données, entraîne une régression autorégressive du débit et signale, sur la dernière mesure, les seuils d'exploitation dépassés (SNR, BER, température, Rx, charge). Ces seuils sont une règle fixe : le risque de panne affiché sur la fiche de l'équipement vient de l'agent de prédiction. |
| 2. Simulation théorique | [server/agents/theoreticalSimAgent.ts](server/agents/theoreticalSimAgent.ts) | Bilan de liaison radio (voir ci-dessous), Shannon-Hartley, taux d'erreur M-QAM, file M/M/1, Erlang-B. |
| 3. Détection d'anomalies | [server/agents/anomalyDetectionAgent.ts](server/agents/anomalyDetectionAgent.ts) | Compare mesuré, prédit et théorique selon des seuils réglables, puis propose des actions préventives. |
| Prédiction de pannes | [server/agents/failurePredictionAgent.ts](server/agents/failurePredictionAgent.ts) | Apprend sur l'historique des alarmes la probabilité d'une alarme majeure dans les prochaines heures, pour chaque équipement (voir plus bas). |
| Synthèse IA (option) | [server/agents/geminiAgent.ts](server/agents/geminiAgent.ts) | Rapport rédigé par Gemini à partir des résultats des trois agents. |

Les types partagés entre serveur et interface sont dans [shared/types.ts](shared/types.ts).

### Technologies et modèles de propagation

L'agent 2 propose 6 préréglages, un par technologie. Les valeurs de chaque préréglage sont consultables via `GET /api/agents/presets`.

| Préréglage | Système | Point de référence | Affaiblissement et disponibilité |
|---|---|---|---|
| FH 18 GHz | Faisceau hertzien | Bond de 10 km, 256-QAM | Espace libre (ITU-R P.525), pluie (P.838-3), gaz (P.676, par plage de fréquence), trajets multiples Vigants-Barnett |
| mmWave 60 GHz | Faisceau hertzien | Bond de 0,7 km, 64-QAM | Idem |
| 2G GSM 900 | Accès radio | Terminal à 3 km, porteuse de 200 kHz | 3GPP TR 38.901 UMa NLOS, masquage log-normal σ = 8 dB |
| 3G UMTS 2100 | Accès radio | Terminal à 1 km, QPSK | Idem |
| 4G LTE 1800 | Accès radio | Terminal à 0,8 km, 20 MHz, 16-QAM | Idem |
| 5G NR 3,5 GHz | Accès radio | Terminal à 0,3 km, 100 MHz, 16-QAM | Idem |

Pour les faisceaux hertziens :

- **Pluie :** A = k·R^α·d. Les coefficients k et α sont calculés à la fréquence de la liaison par les équations de l'ITU-R P.838-3, en polarisation horizontale. La pluie est supposée uniforme sur tout le bond.
- **Disponibilité :** P_coupure = c·(f/4)·D³·10⁻⁵·10^(−M/10), avec f en GHz, D en miles et M la marge par temps clair (Vigants, Bell System Technical Journal, 1975). Elle porte sur les trajets multiples du mois le plus défavorable, avec c = 1 (climat et terrain moyens). Les coupures dues à la pluie n'y sont pas comptées.
- **Domaine de validité :** sous 20 dB de marge, la disponibilité est signalée comme indicative.

Pour l'accès radio, le calcul porte sur la liaison descendante de la station de base vers un terminal de référence :

- **Affaiblissement :** PL = 13,54 + 39,08·log10(d en m) + 20·log10(f en GHz), selon 3GPP TR 38.901 UMa NLOS, avec un terminal à 1,5 m de hauteur.
- **Disponibilité :** probabilité de couverture avec un masquage log-normal, P_coupure = ½·erfc(M / (σ√2)), où M est la marge.
- **Domaine de validité :** au-delà de 5 km, le résultat est signalé comme extrapolé.
- **Modulation :** dans chaque préréglage, elle est choisie pour que le SNR théorique la supporte (BER non codé inférieur à 10⁻⁶).

Ces préréglages sont des valeurs de référence, pas les paramètres d'un réseau réel : ajustez-les à vos équipements.

La technologie de chaque équipement est détectée automatiquement (voir plus bas). La simulation par équipement utilise le préréglage de sa technologie.

## Données

Au démarrage, le serveur charge [data/openrainer_lepida_fh_real.csv](data/openrainer_lepida_fh_real.csv) : 864 relevés réels de 12 liaisons FH pendant une tempête (19 août 2022, Émilie-Romagne). Source : OpenRainER-CML, Lepida S.c.p.A., DOI [10.5281/zenodo.10593848](https://doi.org/10.5281/zenodo.10593848), licence CC BY 4.0.

Ce jeu ne contient que la puissance émise et reçue, la fréquence et la distance. Le débit, le SNR, le BER et la latence en sont absents. Conséquence : l'agent 1 **ne s'entraîne pas** sur ce jeu et l'indique dans ses limitations. Pour obtenir un modèle entraîné, importez des journaux qui contiennent ces mesures, ou utilisez le jeu synthétique intégré (`POST /api/agents/run-pipeline` avec `{"useSample": true}`). Ce jeu synthétique compte 11 équipements, avec toutes les technologies : FH, mmWave, 2G, 3G, 4G et 5G.

#### Alarmes de démonstration, dérivées des mesures

Aucun jeu public d'alarmes radio réelles n'a pu être utilisé. Les jeux trouvés sont soit anonymisés et sans dates, soit sans licence. Le serveur charge donc aussi [data/openrainer_lepida_alarms_2022-08.xlsx](data/openrainer_lepida_alarms_2022-08.xlsx). Ce fichier contient **des alarmes calculées à partir des mesures réelles**, et non des alarmes exportées par un NMS.

**Données d'origine.** Les niveaux reçus (RSL) à la minute des 151 liaisons OpenRainER pendant tout le mois d'août 2022, soit 2 canaux par liaison.

**Règles.** Pour chaque canal, le niveau nominal est le RSL médian du mois. Trois seuils de type NMS lui sont appliqués :

| Code | Sévérité | Condition |
|---|---|---|
| `RSL_DEGRADE` | Mineure | RSL plus de 10 dB sous le nominal |
| `RSL_DEEP_FADE` | Majeure | RSL plus de 20 dB sous le nominal |
| `RX_SIGNAL_LOSS` | Critique | RSL ≤ −90 dBm |

**Levée et apparition.**
- Une alarme apparaît après 2 minutes consécutives au-delà de son seuil.
- Elle est levée après 5 minutes revenues sous le seuil diminué de 3 dB d'hystérésis.
- Les minutes sans mesure ne lèvent ni ne déclenchent d'alarme.

**Résultat.** 4 978 alarmes. À l'import, les alarmes des deux canaux d'une même liaison sont fusionnées : il reste 3 718 alarmes sur 140 liaisons, dont 400 critiques, 1 123 majeures et 2 195 mineures.

**Reproduire le fichier.** Les scripts sont [scripts/derive_openrainer_alarms.py](scripts/derive_openrainer_alarms.py) (Python, avec numpy et netCDF4) et [scripts/build_alarms_xlsx.ts](scripts/build_alarms_xlsx.ts). Ils prennent en entrée l'archive mensuelle `CML_202208…nc.gz` du jeu OpenRainER-CML.

L'interface, l'API (`source_note`), le rapport et la prédiction rappellent l'origine de ces alarmes tant qu'elles sont chargées. Importer vos propres alarmes les remplace.

Colonnes reconnues à l'import (avec alias français et anglais) : `timestamp`, `node_id`, `tech_type`, `throughput_mbps`, `capacity_mbps`, `tx_power_dbm`, `rx_power_dbm`, `snr_db`, `ber`, `latency_ms`, `packet_loss_pct`, `jitter_ms`, `temperature_c`, `cpu_usage`, `distance_km`, `frequency_ghz`.

### Import Excel

Le bouton « Importer CSV / Excel » accepte aussi les classeurs `.xlsx`, `.xlsm`, `.xls` et `.ods` (5 Mo maximum). Chaque onglet est classé d'après ses en-têtes de colonnes :

- **mesures** : au moins une colonne de mesure (RSL, TSL, SNR, débit…). Ces lignes alimentent les trois agents ;
- **alarmes** : une colonne de sévérité et une colonne de code ou de description. Les sévérités françaises et anglaises sont normalisées, les doublons sont fusionnés, et les alarmes du type LOS, LOF ou lien coupé sont marquées « coupure de service probable » ;
- **inventaire** : constructeur, modèle, type d'élément (eNodeB, BTS, faisceau hertzien…), sysDescr, sysObjectID ou adresse IP ;
- **format long** : une ligne par équipement, indicateur et date (colonnes nom d'indicateur + valeur). Les indicateurs qui sont des mesures radio (RSL, SNR, BER, débit…) sont regroupés en lignes de mesures pour les agents. Les autres, par exemple des taux de succès RRC, sont conservés comme **KPI bruts** (`GET /api/kpis`), sans conversion ni valeur inventée ;
- les autres onglets sont ignorés, avec la raison.

La ligne d'en-tête est cherchée dans les 10 premières lignes, donc un titre au-dessus du tableau ne gêne pas. Les dates Excel n'ont pas de fuseau horaire : elles sont lues comme des heures UTC. Les horodatages Unix (10 ou 13 chiffres) sont déjà en UTC.

Les en-têtes chinois des exports Huawei U2000/U2020 (网元名称, 告警级别, 告警标题, 指标名称…) sont reconnus. Les niveaux 一级 à 四级 sont convertis en critique, majeure, mineure et avertissement, et les valeurs du type `{name=二级告警, id=2}` sont décodées. Un classeur sans mesures (alarmes, inventaire ou KPI) complète les données déjà chargées. On peut donc importer l'un après l'autre les fichiers d'un même export.

### Détection automatique des équipements

Pour chaque équipement, le serveur déduit plusieurs informations, puis affiche les indices utilisés et un niveau de confiance :

- le constructeur et le modèle ;
- le **système** : faisceau hertzien ou accès radio ;
- la **technologie** : FH, mmWave, 2G, 3G, 4G ou 5G.

**Indices utilisés, du plus fiable au moins fiable :**
1. le numéro d'entreprise IANA du sysObjectID ;
2. les signatures constructeur : Huawei, Ericsson, Nokia, ZTE, Samsung, Ceragon, SIAE, Aviat…, y compris leurs noms chinois 华为, 中兴… ;
3. le type d'élément : BTS, NodeB, eNodeB, gNodeB, RTN, MINI-LINK… ;
4. la bande de fréquence : 900 MHz pour la 2G, 1800 MHz pour la 4G, 2100 MHz pour la 3G, 3,5 GHz pour la 5G, 6 à 50 GHz pour le FH, 50 à 100 GHz pour le mmWave ;
5. le nom de l'équipement.

**Matériel multi-technologies.** Le matériel de station de base partagé entre générations (BBU, RRU, AAU, Flexi, AirScale…) est classé « accès radio, génération indéterminée ».

**Équipements hors périmètre.** Sont reconnus comme hors périmètre :
- les fonctions de cœur de réseau (MME, SMF, AMF, MSC, HLR…) ;
- le transport optique (DWDM, OTN, SDH, porteuse à 190 THz) ;
- les routeurs et commutateurs IP.

Ces équipements restent listés, avec le motif, mais leurs mesures, alarmes et KPI ne sont **pas analysés**. Un avertissement le signale. Un fichier qui ne contient que des équipements hors périmètre est refusé (HTTP 422).

**Méthode.** Cette détection fonctionne par **règles déterministes** et n'est pas un modèle d'apprentissage. Quand la technologie manque dans les mesures, celle qui a été détectée la complète, sauf si elle ne repose que sur le nom.

### Collecte SNMP en temps réel

Le serveur interroge les équipements en SNMP v1, v2c ou v3 à intervalle régulier, et reçoit leurs traps. Le panneau « Collecte SNMP en temps réel » de l'onglet « Équipements & mesures » démarre et arrête la collecte, et affiche l'état de chaque équipement. Démarrer la collecte remplace les données affichées. Importer un autre jeu de données l'arrête.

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

### Réception syslog en temps réel

Le serveur peut recevoir le syslog que les équipements lui envoient. Le panneau « Réception syslog en temps réel » de l'onglet « Équipements & mesures » démarre et arrête la réception, compte les messages et affiche les derniers reçus. La réception ne modifie pas les mesures affichées, et elle continue quand un autre jeu de données est chargé.

**Configuration.** Copiez [config/syslog.example.json](config/syslog.example.json) en `config/syslog.json`. Ce fichier liste les adresses de vos équipements : il n'est pas versionné. Le port et les adresses autorisées viennent uniquement de ce fichier, jamais d'une requête HTTP. Ses paramètres :

| Paramètre | Rôle |
|---|---|
| `udp`, `tcp` | Transports et ports d'écoute. UDP (RFC 5426) est actif par défaut, TCP (RFC 6587) est désactivé. |
| `sources` | Adresses ou réseaux IPv4 (`198.51.100.0/24`) autorisés à envoyer. Cette liste est obligatoire. |
| `node_id` | Nom d'équipement à utiliser pour une adresse donnée. Par défaut, c'est le nom écrit dans le message, ou à défaut l'adresse. |
| `alarm_max_severity` | Sévérité à partir de laquelle un message devient une alarme (3 = `err` par défaut). |

Le port standard 514 demande des droits administrateur : l'exemple utilise donc 5514. Pour démarrer la réception au lancement du serveur, définissez `SYSLOG_AUTOSTART=1`. La variable `SYSLOG_CONFIG` change le chemin du fichier de configuration.

**Formats lus** ([server/syslog/syslogMessage.ts](server/syslog/syslogMessage.ts)) :
- RFC 5424, RFC 3164 (avec ou sans nom d'hôte), ou un en-tête `<PRI>` suivi d'une date ISO ou du texte seul ;
- en TCP, les messages comptés en octets (`LONGUEUR message`) ou séparés par un retour à la ligne.

L'heure retenue est celle de l'équipement si elle porte un fuseau horaire et ne s'écarte pas de plus de 24 h de l'heure de réception. Sinon, c'est l'heure de réception, en particulier pour la RFC 3164, qui n'a ni année ni fuseau.

**Ce que deviennent les messages.**
- **Message de sécurité** (connexion, changement de configuration, redémarrage, porte du site…) : il devient un événement de l'onglet Sécurité, avec l'origine « syslog ». Il n'est pas compté en plus comme alarme.
- **Autre message de sévérité `err` ou plus grave** : il devient une alarme. `emerg`, `alert` et `crit` donnent une alarme critique, `err` une alarme majeure. La coupure de service n'est pas déduite d'un message syslog.
- **Autres messages** : ils sont seulement listés dans le panneau.

L'onglet Sécurité se met à jour toutes les 15 s pendant la réception.

**Limites.**
- Le syslog n'est pas authentifié. Une adresse source UDP peut être usurpée : le filtrage par adresse limite le bruit, mais ce n'est pas un contrôle d'accès. Réservez le port au réseau de gestion, par exemple avec un pare-feu.
- Le syslog chiffré (TLS, RFC 5425) n'est pas pris en charge.
- Les alarmes syslog s'ajoutent à la liste d'alarmes du jeu de données affiché : charger un autre jeu de données remplace cette liste.

### Prédiction de pannes

L'onglet « Prédiction de pannes » estime, pour chaque équipement, la probabilité d'une **panne dans les H prochaines heures**. Une panne est définie comme au moins une alarme de sévérité majeure ou critique. L'horizon H se règle de 1 à 48 h, avec **6 h par défaut**. Un évanouissement radio (pluie, propagation) se forme et se résorbe en quelques heures : c'est l'échelle de temps où une alerte reste utile. Le modèle apprend à partir des alarmes importées (Excel, CSV) ou reçues par traps SNMP.

**Méthode.**
1. **Fenêtres d'observation.** L'historique est découpé en fenêtres d'une heure par équipement. Pour chaque fenêtre, 14 variables décrivent uniquement les alarmes déjà apparues, jamais les suivantes. 11 portent sur l'équipement lui-même :
   - nombre d'alarmes majeures et mineures sur 1 h, 6 h et 24 h ;
   - hausse des alarmes mineures ;
   - alarmes à impact service ;
   - codes d'alarme différents ;
   - alarmes actives ;
   - heures depuis la dernière alarme majeure.

   Les 3 autres décrivent le **contexte réseau** : le nombre d'autres équipements en alarme majeure sur 1 h et 6 h, et en alarme mineure sur 1 h. Une averse touche plusieurs liaisons voisines presque en même temps, d'où l'intérêt de ces variables.
2. **Modèle.** Une régression logistique régularisée (L2) relie ces variables à l'apparition d'une panne. Elle est ajustée par la méthode de Newton (IRLS), avec un pas réduit tant que la perte ne baisse pas. Elle est écrite sans bibliothèque et ses poids sont affichés : on voit ce que le modèle a appris et ce qui fait monter le risque de chaque équipement.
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

**Résultat sur les alarmes de démonstration (dérivées des mesures OpenRainER, août 2022).**

Données : 140 liaisons FH et 1 519 pannes. L'entraînement couvre du 1er au 22 août, le test du 22 au 31 août, avec environ 375 pannes en test.

| Horizon | AUC | F1 modèle | F1 règle naïve | Précision / rappel |
|---|---|---|---|---|
| 1 h | 0,84 | 0,11 | 0,06 | 11 % / 10 % |
| 3 h | 0,75 | 0,06 | 0,04 | 5 % / 6 % |
| **6 h (défaut)** | 0,65 | 0,11 | 0,03 | 8 % / 18 % |
| 12 h | 0,58 | 0,06 | 0,05 | 6 % / 6 % |
| 24 h | 0,66 | 0,26 | 0,26 | 24 % / 30 % |

**Lecture.**
- **Classement :** à court terme, le modèle classe nettement mieux les situations que le hasard (AUC 0,84 à 1 h).
- **Comparaison :** il fait mieux que la règle naïve jusqu'à 12 h. À 24 h, il ne fait pas mieux qu'elle.
- **Précision :** elle reste faible. Une alerte sur dix environ est suivie d'une panne, car un évanouissement dû à la pluie est en partie imprévisible à partir des seules alarmes.
- **Variables utiles :** les plus fortes sont celles du contexte réseau, c'est-à-dire les autres liaisons déjà en alarme.

**Portée de ces chiffres.** Ces alarmes sont dérivées des mesures par des seuils. Les chiffres valident donc la méthode, pas sa performance sur les alarmes d'un vrai NMS : il faut l'historique d'alarmes réel de votre réseau pour conclure.

Le modèle ne voit que les alarmes, ni les mesures radio ni les KPI. Une panne qui survient sans alarme précurseur ne peut pas être anticipée.

### Tableau de bord et rapport de maintenance

**Tableau de bord.** Le premier onglet montre :
- en tête, le bloc **« À décider »** : les incidents de sécurité, les propositions QoS et les propositions de veille qui attendent la décision de l'équipe, les plus urgents d'abord (gravité de l'incident ; rétablissement de la qualité avant le brouillage, la capacité puis la puissance ; plus grande économie d'énergie). Chaque carte ouvre son onglet. Le bloc indique aussi si la collecte SNMP et la réception syslog sont actives ; il se met à jour toutes les 30 s pendant la collecte ;
- les alarmes actives, dont les critiques et majeures, et celles à impact service ;
- les équipements à risque de panne élevé à 6 h ;
- les équipements détectés, par technologie radio, avec ceux hors périmètre ;
- un histogramme des alarmes par heure (historique de 3 jours ou moins) ou par jour, empilé par sévérité. Il a une info-bulle au survol et une vue tableau ;
- les équipements au risque de panne le plus élevé ;
- les équipements les plus en alarme ;
- les six interventions les plus prioritaires du superviseur radio.

**Rapport.** Le bouton « Rapport » ajoute une section « Alarmes et prédiction de pannes », imprimable en PDF par le navigateur. Son bouton **Export Excel** (`GET /api/report/maintenance.xlsx`) télécharge un classeur de 8 onglets :

| Onglet | Contenu |
|---|---|
| Synthèse | Chiffres clés : équipements, alarmes par sévérité et leur origine, état des liaisons mesurées, risque de panne et scores du modèle, propositions QoS et énergie, incidents de sécurité, décisions de l'équipe |
| Équipements | Une ligne par équipement : constructeur, modèle, technologie, état des mesures (agent 3), risque de panne et son facteur principal, alarmes |
| Actions préventives | Inspections pour les équipements à risque de panne élevé, puis actions de l'agent 3, de la plus urgente à la moins urgente |
| Alarmes | Toutes les alarmes, de la plus récente à la plus ancienne |
| Prédiction de pannes | Méthode, période d'entraînement et de test, scores comparés à la règle naïve, poids du modèle, remarques |
| Optimisation QoS | Une ligne par proposition : levier, objectif, valeur actuelle et proposée, gain attendu, précaution, preuves |
| Énergie | Une ligne par équipement : charge, proposition de veille et économie estimée, ou la raison de l'absence de proposition |
| Sécurité | Une ligne par incident : gravité, période, réponse graduée et ses actions, effet sur le service, preuves |

Les onglets QoS, Énergie et Sécurité indiquent pour chaque proposition la décision de l'équipe (« validée », « rejetée » ou « en attente »), avec sa date et son commentaire. Le classeur garde ainsi la trace de ce qui a été décidé (voir « Décisions de l'équipe »).

Les textes venant des fichiers importés sont écrits comme du texte et jamais comme des formules Excel.

### Superviseur radio

L'onglet « Superviseur » ([server/agents/supervisorAgent.ts](server/agents/supervisorAgent.ts)) fait le diagnostic de chaque équipement radio à partir des mesures, des alarmes, du bilan théorique et du risque de panne appris. Le tableau de bord en reprend les six interventions les plus prioritaires.

| Fonction | Méthode |
|---|---|
| Dégradation avant la panne | Tendance du niveau reçu et du SNR sur les 2 dernières heures (moindres carrés). Une tendance compte seulement si elle dépasse le bruit de mesure. Le temps restant avant le seuil critique (sensibilité du récepteur, SNR critique) est calculé. Une dégradation est signalée si ce seuil est atteint en moins de 24 h. Un équipement sans mesure peut aussi être signalé si le modèle de prédiction l'estime à risque élevé. |
| Congestion | Charge mesurée (débit / capacité) et charge prévue à l'horizon de la prévision, comparées aux seuils réglables de l'onglet Anomalies (78 % et 92 % par défaut). Sans débit mesuré, la congestion n'est évaluée que par les alarmes de charge. |
| Brouillage | Signature d'un brouillage : le SNR baisse d'au moins 3 dB alors que le niveau reçu reste stable (à ±1,5 dB). Il y a **brouillage entre sites voisins** quand plusieurs sites voisins sur la même bande (à 5 % près) ont cette signature en même temps. |
| Causes probables | Règles appliquées aux mesures et aux alarmes, avec un niveau de confiance et la preuve chiffrée de chaque cause : coupure, pluie (baisse du niveau reçu commune aux liaisons voisines), désalignement (baisse limitée à un seul bond), émetteur (baisse de la puissance émise), brouillage, congestion, problème thermique, alimentation, antenne, défaut matériel. |
| Actions correctives | Une ou plusieurs actions par cause, adaptées au système (FH ou accès radio), avec l'équipe concernée et l'urgence. Une intervention immédiate n'est proposée que pour une cause de confiance élevée. |
| Priorité | Score de 0 à 100, somme de facteurs affichés : seuil franchi (+60), dégradation selon le délai (+15 à +40), risque de panne appris (jusqu'à +25), congestion, brouillage, écart au bilan théorique, alarmes actives. Niveaux : P1 ≥ 60 (immédiate), P2 ≥ 35 (sous 24 h), P3 ≥ 15 (planifiée), P4 (surveillance). |

**Sites voisins.** Ils sont trouvés seulement à partir des coordonnées présentes dans la source : colonnes `site_lat` / `site_lon`, `latitude` / `longitude`, ou `site_0_lat` / `site_1_lat` pour les deux extrémités d'une liaison. Pour une liaison, la position retenue est le milieu du bond. Deux sites sont voisins à moins de 10 km (variable d'environnement `NEIGHBOUR_RADIUS_KM`). Sans coordonnées, aucun voisinage n'est inventé : le brouillage reste « suspecté » sans être localisé.

**Référence d'une baisse.** Une baisse est mesurée par rapport au début de l'historique. Elle l'est aussi par rapport au niveau théorique, mais seulement si les paramètres de la liaison sont tous connus. Sinon, des gains d'antenne pris par défaut fausseraient la comparaison.

**Limites.**
- Les actions sont des propositions pour l'équipe : rien n'est envoyé aux équipements.
- Le brouillage n'est pas évaluable sans SNR mesuré. C'est le cas des liaisons OpenRainER, qui ne mesurent que le niveau reçu.
- Le jeu intégré place ses sites à des positions fictives et contient deux cellules 5G voisines qui se brouillent, pour montrer la détection entre sites.

### Optimisation de la QoS

L'onglet « Optimisation QoS » ([server/agents/qosOptimizer.ts](server/agents/qosOptimizer.ts)) propose des réglages pour chaque équipement radio, à partir des mesures et du diagnostic du superviseur. Chaque proposition donne les mesures qui la justifient, le gain attendu, une précaution et l'équipe concernée. L'équipe la **valide** ou la **rejette**. La plateforme n'envoie rien aux équipements : une proposition validée s'applique sur le gestionnaire du constructeur.

| Levier | Propositions |
|---|---|
| Modulation | **FH et mmWave :** monter en modulation quand le SNR bas récent (10ᵉ centile sur 2 h) dépasse le seuil de la modulation supérieure de 3 dB ; descendre quand il ne tient plus la modulation en place. **Cellules 4G/5G :** activer une modulation plus élevée. Une cellule dont le SNR est trop bas est signalée comme problème, car sa modulation suit l'adaptation de lien. **Sans SNR mesuré** (FH) : le niveau reçu est comparé aux sensibilités du profil ; si les évanouissements passent sous le seuil de la modulation nominale mais restent au-dessus de QPSK, vérifier que l'ACM est actif. |
| Puissance | Activer l'ATPC quand la marge par temps clair dépasse 16 dB (10 dB gardés). Augmenter la marge du bond quand un évanouissement passe sous le seuil QPSK. Rétablir une puissance émise en baisse. Sur une cellule brouillée, baisser la puissance par pas de 1 dB tant que la marge de couverture reste d'au moins 6 dB. |
| Beamforming | Cellules 5G : restreindre les faisceaux orientés vers la cellule voisine brouillée ; activer le MU-MIMO en cas de congestion. Liaisons mmWave désalignées : relancer l'alignement automatique du faisceau. Antenne active supposée, confiance faible à moyenne. |
| Ressources radio | Cellule congestionnée : délester vers les cellules voisines mesurées, chargées à moins de 60 % et sans dégradation ni brouillage. S'il n'y en a pas, ajouter une porteuse. Liaison FH congestionnée : élargir ou agréger un canal. Brouillage entre sites : réattribuer le canal. |

**Seuils de modulation.** Une modulation est gardée tant que son BER reste sous le seuil de risque de l'onglet Anomalies (10⁻⁵ par défaut). Les seuils de SNR sont calculés avec le modèle AWGN sans codage de l'application. Ils sont donc prudents : avec le codage, les seuils des constructeurs sont plus bas, et la fiche du constructeur fait foi.

**Limites.**
- Les équipements en panne sont exclus : il faut d'abord rétablir le service (voir Superviseur).
- Sans SNR ni débit mesurés, les leviers correspondants sont marqués « non évalués ». C'est le cas des liaisons OpenRainER : seules les propositions fondées sur le niveau reçu y apparaissent.

### Économie d'énergie

L'onglet « Énergie » ([server/agents/energySaving.ts](server/agents/energySaving.ts)) repère les périodes de faible activité de chaque cellule dans la charge mesurée (débit / capacité). Il propose une mise en veille, que l'équipe valide ou rejette. La plateforme n'envoie rien aux équipements.

| Proposition | Condition |
|---|---|
| Veille de la cellule | Charge sous 20 % pendant au moins 60 min d'affilée. Une cellule mesurée à moins de 1 km (couverture supposée commune) reprend le trafic : sa charge maximale, plus le trafic repris, doit rester sous 70 %. Aucune veille n'est proposée si une cellule proche est congestionnée, car la cellule doit rester disponible pour la délester. |
| Veille partielle | Charge sous 30 % pendant au moins 60 min. Une branche d'émission est coupée (MIMO 2×2 → 1 voie) ; en 5G, une partie des voies d'antenne et la veille de symboles ; en 2G, les TRX de trafic, en gardant le TRX BCCH. La cellule reste en service avec un débit crête réduit. |

Quand les deux sont possibles, la proposition qui économise le plus est retenue et l'autre est citée comme alternative. Chaque proposition indique la période de faible activité, les preuves, une précaution et la règle de réveil.

**Estimation du gain.** Le gain vient du modèle de consommation EARTH d'une macro-station (G. Auer et al., « How much energy is needed to run a wireless network? », IEEE Wireless Communications, 2011) :
- en service, P = N·(P0 + Δp·P_émise), avec N = 2 chaînes par cellule, P0 = 130 W, Δp = 4,7 et la puissance émise mesurée ;
- en veille, P = N·75 W ;
- le surcoût de la cellule qui reprend le trafic est déduit.

Ce sont des estimations, pas des relevés de compteur. Pour une antenne active 5G, le modèle sous-estime la consommation. Avec ces valeurs, la veille complète ne l'emporte que si la cellule qui reprend le trafic a une capacité bien plus grande.

**Limites.**
- Les heures creuses habituelles ne sont données que si l'historique couvre au moins 24 h ; sinon, le gain est calculé sur la période observée.
- Les faisceaux hertziens ne sont jamais mis en veille, car la liaison serait coupée. La réduction de puissance rayonnée relève de l'ATPC (onglet Optimisation QoS). Les liaisons OpenRainER n'ont donc aucune proposition.
- Le jeu intégré contient deux cellules peu chargées pour la démonstration : ENB-4G-02, à côté de ENB-4G-01, et GNB-5G-05, isolée.

### Sécurité

L'onglet « Sécurité » ([server/agents/securityAgent.ts](server/agents/securityAgent.ts)) détecte les intrusions et les comportements suspects, ainsi que le brouillage volontaire.

**Sources analysées.**
- **Journal de sécurité injecté** : bouton « Importer un journal » ou `POST /api/security/upload`. Formats lus ([server/agents/securityLog.ts](server/agents/securityLog.ts)) : syslog RFC 3164 ou RFC 5424, lignes commençant par une date ISO, ou CSV avec les colonnes horodatage, équipement et message. Un journal importé par « Journaux » est aussi lu, s'il contient des événements de sécurité.
- **Syslog reçu en direct** des équipements (voir « Réception syslog en temps réel »).
- **Alarmes et traps SNMP déjà reçus** : échecs d'authentification SNMP (`authenticationFailure`), redémarrages (`coldStart`, `warmStart`) et alarmes de porte ou d'intrusion.
- **Mesures radio**, pour la signature d'un brouillage.

Seules les lignes qui correspondent à un événement de sécurité sont gardées : échec ou réussite de connexion, requête SNMP refusée, changement de configuration (marqué « radio » s'il touche la puissance, la fréquence, le canal ou le tilt), redémarrage et accès au site.

| Incident | Règle | Réponse |
|---|---|---|
| Compte compromis | Au moins 5 échecs de connexion depuis la même source en 10 min, puis une connexion réussie depuis cette source dans l'heure. Les changements faits dans les 2 h suivantes sont rattachés à l'incident. | 4 : désactiver le compte, bloquer l'adresse, restaurer la configuration, escalader au SOC |
| Tentatives répétées | Au moins 5 échecs en 10 min, sans connexion réussie ensuite | 3 : bloquer l'adresse sur l'accès de gestion |
| Échecs isolés | Au moins 3 échecs, sans rafale | 1 : surveiller |
| Requêtes SNMP refusées | Au moins 3 requêtes refusées | 2 : vérifier la configuration SNMP ; restreindre l'accès au NMS |
| Changement de configuration | Hors heures ouvrées (7 h–20 h UTC), ou par un compte sans connexion journalisée sur l'équipement | 2 : retrouver l'auteur et le ticket, comparer avec la sauvegarde |
| Redémarrages répétés | Au moins 2 redémarrages en 24 h | 2 : vérifier la cause |
| Accès au site | Alarme de porte ou d'intrusion | 2 pendant les heures ouvrées ; 3 la nuit (astreinte, équipe sur site) |
| Brouillage soudain | SNR en chute d'au moins 6 dB en quelques mesures, alors que le niveau reçu reste stable (à ±1,5 dB) | 3 : mesure spectrale et localisation, délestage, ne pas monter la puissance |
| Brouillage sur plusieurs cellules | La même chute, au même moment, sur plusieurs cellules voisines | 4 : en plus, signalement à l'autorité de régulation des fréquences |

Les niveaux de réponse sont gradués : 1 surveiller, 2 vérifier, 3 contenir, 4 isoler et escalader. Chaque incident affiche ses preuves, l'équipe concernée et l'effet de la réponse sur le service. L'équipe valide ou rejette la réponse. Rien n'est appliqué automatiquement, et aucune réponse ne coupe une cellule.

**Limites.**
- Les journaux sans fuseau horaire sont lus en UTC, et les heures ouvrées sont exprimées en UTC.
- Le brouillage n'est recherché que sur les cellules dont le SNR est mesuré : il n'y en a pas dans les données OpenRainER.
- Le jeu intégré charge un journal de sécurité de démonstration, généré par le programme et signalé comme tel dans l'interface. Ses adresses IP viennent des plages réservées à la documentation (RFC 5737). Il contient aussi une cellule brouillée, ENB-4G-03, et ce journal est retiré quand un autre jeu de données est chargé.

### Décisions de l'équipe

Les propositions QoS, les veilles et les réponses de sécurité sont validées ou rejetées par l'équipe ; la plateforme n'applique rien aux équipements. Les décisions sont enregistrées dans `data/decisions.json` ([server/decisionStore.ts](server/decisionStore.ts)) et sont donc conservées au redémarrage du serveur. La variable `DECISIONS_FILE` change l'emplacement du fichier.

- Ce fichier décrit l'activité de votre réseau : il n'est pas versionné.
- Il contient la décision en cours de chaque proposition (statut, date, commentaire) et l'historique de toutes les décisions et annulations, dans la limite des 10 000 plus récentes. `GET /api/decisions` donne cet historique.
- Chaque enregistrement écrit d'abord un fichier temporaire, puis le renomme : un arrêt brutal ne laisse jamais un fichier à moitié écrit.
- Un fichier illisible au démarrage est renommé (`decisions.json.illisible-<date>`) et jamais écrasé.
- Si l'écriture échoue (disque plein, droits), la décision reste en mémoire et l'écran affiche un avertissement : elle sera perdue au redémarrage.

Une décision est liée à l'identifiant de la proposition, qui dépend de l'équipement et de la valeur proposée. Si les mesures changent la proposition, la nouvelle proposition est « en attente » ; l'ancienne décision reste dans l'historique.

## Limites connues

- **Jeu synthétique intégré** : `useSample` charge des journaux générés par programme (`server/agents/sampleLogs.ts`), pas des mesures réelles.
- **Alarmes de démonstration** : elles sont dérivées des mesures par des seuils, et non exportées d'un NMS (voir « Données »).
- **Accès radio** : le bilan théorique est celui d'un terminal de référence avec un modèle statistique (38.901). Il ne remplace pas une étude de couverture ni les compteurs de performance de l'OMC.
- **Pas d'authentification** : CORS est ouvert et le serveur écoute sur `0.0.0.0`. L'état est global : tout client peut remplacer le jeu de données ou les seuils pour tous les autres. À n'utiliser que sur un réseau de confiance.

## Principaux endpoints

| Méthode | Chemin | Rôle |
|---|---|---|
| GET | `/api/agents/pipeline` | État courant des trois agents |
| POST | `/api/agents/run-pipeline` | Relance le pipeline (`useSample`, `useEuropeanFh`, `horizonMinutes`, `epochs`, `theoreticalParams`) |
| POST | `/api/agents/upload-logs` | Import d'un fichier de journaux (`content`, `fileName`, `mode`) |
| POST | `/api/agents/upload-excel` | Import d'un classeur Excel (`fileName`, `contentBase64`, `horizonMinutes`, `epochs`) |
| GET | `/api/equipment` | Équipements détectés, avec les indices et le niveau de confiance |
| GET | `/api/alarms` | Alarmes des équipements radio (`node_id`, `active=1`, `limit`) ; `source_note` indique des alarmes dérivées |
| GET | `/api/dashboard` | Données du tableau de bord (alarmes par sévérité et dans le temps, équipements, risque de panne ; `horizon_h`, défaut 6) |
| GET | `/api/report/maintenance.xlsx` | Rapport Excel : maintenance préventive, optimisation QoS, énergie et sécurité avec les décisions de l'équipe (`horizon_h`, défaut 6) |
| GET | `/api/prediction` | Risque de panne par équipement, évaluation et poids du modèle (`horizon_h`, 1 à 72, défaut 6) |
| GET | `/api/supervision` | Superviseur radio : dégradations, congestion, brouillage, causes probables, actions proposées et priorités (`horizon_h` du risque de panne, défaut 6) |
| GET | `/api/qos` | Optimisation de la QoS : propositions de modulation, puissance, beamforming et ressources radio, avec leur décision |
| POST | `/api/qos/decision` | Décision de l'équipe sur une proposition (`id`, `status` : `validée`, `rejetée` ou `null` pour annuler, `comment`) |
| GET | `/api/energy` | Économie d'énergie : périodes de faible activité, propositions de veille et gain estimé |
| POST | `/api/energy/decision` | Décision de l'équipe sur une proposition de veille (mêmes champs que `/api/qos/decision`) |
| GET | `/api/security` | Sécurité : événements, incidents et réponses graduées proposées |
| POST | `/api/security/upload` | Injection d'un journal de sécurité (`fileName`, `content`, `mode` : `replace` ou `append`) |
| POST | `/api/security/decision` | Décision de l'équipe sur la réponse à un incident (mêmes champs que `/api/qos/decision`) |
| GET | `/api/overview` | Bloc « À décider » du tableau de bord : incidents et propositions en attente de décision, état de la collecte SNMP et syslog |
| GET | `/api/decisions` | Fichier des décisions, nombre de décisions en cours et historique, du plus récent au plus ancien (`limit`, défaut 200) |
| GET | `/api/agents/presets` | Préréglages des 6 technologies radio |
| GET | `/api/snmp/status` | État de la collecte SNMP (équipements, dernières valeurs, traps), sans aucun secret |
| POST | `/api/snmp/start` | Démarre la collecte SNMP selon `config/snmp.json` |
| POST | `/api/snmp/stop` | Arrête la collecte SNMP et le récepteur de traps |
| GET | `/api/syslog/status` | État de la réception syslog : ports, messages reçus et refusés, derniers messages |
| POST | `/api/syslog/start` | Démarre la réception syslog selon `config/syslog.json` |
| POST | `/api/syslog/stop` | Arrête la réception syslog |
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
- `data/openrainer_lepida_alarms_2022-08.xlsx` : œuvre dérivée du même jeu. Les alarmes ont été calculées à partir des RSL mesurés par `scripts/derive_openrainer_alarms.py`. Ce ne sont pas des alarmes publiées par Lepida.
