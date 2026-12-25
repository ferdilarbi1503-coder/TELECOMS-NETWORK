import type {
  AlarmEvent,
  DetectedEquipment,
  EquipmentLogEntry,
  RadioSystem,
  TechPresetId,
} from '../../shared/types.js';

/**
 * Automatic identification of the radio equipment.
 *
 * The application supervises radio systems only: microwave links (FH, mmWave/E-band)
 * and TETRA sites and the radio access network (2G, 3G, 4G, 5G base stations). Identification is
 * rule-based and deterministic: vendor signatures in sysDescr / model names, IANA
 * private enterprise numbers in sysObjectID, frequency bands and equipment names.
 * Equipment recognised as something else (core network, optical transport, IP routers)
 * is marked out of scope. Every clue used is listed in `detection_basis`.
 */
export const DETECTION_METHOD =
  'Identification par règles déterministes : signatures constructeur (sysDescr, modèle), numéros d’entreprise IANA dans le sysObjectID (1.3.6.1.4.1.<n>), type d’élément (eNodeB, gNodeB, BTS…), bande de fréquence et nom de l’équipement. Périmètre : systèmes radio (faisceaux hertziens et réseau d’accès 2G/3G/4G/5G) ; le cœur de réseau, la fibre et les routeurs IP sont signalés hors périmètre. Ce n’est pas un modèle d’apprentissage : chaque indice utilisé est affiché.';

/** Everything known about one node before detection, whatever the source. */
export interface NodeObservation {
  node_id: string;
  measurement_rows?: number;
  tech_hint?: string;
  frequency_ghz?: number;
  vendor?: string;
  model?: string;
  sys_descr?: string;
  sys_object_id?: string;
  ip_address?: string;
  /** Network-element type column (e.g. "eNodeB", "RTN 950", "SMF"). */
  ne_type?: string;
  kpi_samples?: number;
}

interface VendorSignature {
  vendor: string;
  enterprise: number[];
  pattern: RegExp;
}

// IANA Private Enterprise Numbers: https://www.iana.org/assignments/enterprise-numbers
const VENDORS: VendorSignature[] = [
  // Chinese names as written in operator exports: 华为 Huawei, 爱立信 Ericsson, 诺基亚/贝尔 Nokia, 中兴 ZTE
  {
    vendor: 'Huawei',
    enterprise: [2011],
    pattern: /huawei|华为|optix|\brtn\s?-?\d{3}|\bosn\s?\d{3,4}|\b[bd]bs\s?3900|\bbts\s?3\d{3}|\bbbu\s?\d{4}|\brru\s?\d{4}|\baau\s?\d{4}/i,
  },
  {
    vendor: 'Ericsson',
    enterprise: [193],
    pattern: /ericsson|爱立信|mini-?link|\brbs\s?\d{4}|\bbaseband\s?\d{4}|\bradio\s?\d{4}|\bair\s?\d{4}|\brouter\s?6\d{3}\b/i,
  },
  {
    vendor: 'Nokia (Alcatel-Lucent)',
    enterprise: [637, 94],
    pattern: /nokia|诺基亚|上海贝尔|alcatel|wavence|9500\s?mpr|flexi|airscale|1830\s?pss|\b77[05]0\b/i,
  },
  { vendor: 'ZTE', enterprise: [3902], pattern: /\bzte\b|中兴|zxmw|zxsdr|zxran|zxctn|zxr10|zxone/i },
  { vendor: 'Samsung', enterprise: [236], pattern: /samsung/i },
  { vendor: 'Ceragon', enterprise: [2281], pattern: /ceragon|fibeair|\bip-?[25]0[a-z]?\b/i },
  { vendor: 'SIAE Microelettronica', enterprise: [3373], pattern: /\bsiae\b|alfo\s?plus|alfo\+/i },
  { vendor: 'Aviat Networks', enterprise: [2509], pattern: /aviat|harris\s*stratex|\beclipse\b|\bwtm\s?\d{4}|\bctr\s?8\d{3}/i },
  { vendor: 'Cambium Networks', enterprise: [17713], pattern: /cambium|\bptp\s?\d{3}\b/i },
  { vendor: 'Ubiquiti', enterprise: [41112], pattern: /ubiquiti|airfiber|airmax/i },
  { vendor: 'Motorola Solutions', enterprise: [161], pattern: /motorola|dimetra/i },
  // Not radio, but recognised so that their equipment is reported out of scope
  { vendor: 'Cisco', enterprise: [9], pattern: /cisco|ios[- ]xr|\basr\s?9\d{2,3}\b|\bncs\s?\d{3,4}\b/i },
  { vendor: 'Juniper Networks', enterprise: [2636], pattern: /juniper|junos|\bmx\d{2,4}\b|\bacx\d{3,4}\b/i },
  { vendor: 'MikroTik', enterprise: [14988], pattern: /mikrotik|routeros/i },
];

export const TECH_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'faisceau hertzien',
  mmwave_60ghz: 'mmWave / E-band',
  tetra_400: 'TETRA',
  gsm_900: '2G (GSM)',
  umts_2100: '3G (UMTS)',
  lte_1800: '4G (LTE)',
  nr_5g_3500: '5G NR',
};

export function systemOf(tech: TechPresetId): RadioSystem {
  return tech === 'microwave_18ghz' || tech === 'mmwave_60ghz' ? 'faisceau_hertzien' : 'acces_radio';
}

/** Radio technology written in text (model, sysDescr, element type). Order matters: most specific first. */
const TEXT_TECH_RULES: { pattern: RegExp; tech: TechPresetId }[] = [
  // \b keeps "Baseband" from reading as E-band
  { pattern: /\be-?band\b|\b(70|80)\s?ghz\b|\bv-?band\b|60\s?ghz|\bmmw/i, tech: 'mmwave_60ghz' },
  { pattern: /tetra(?!pol)|dimetra/i, tech: 'tetra_400' },
  { pattern: /gnodeb|\bgnb\b|\b5g\b|\bnr\b|\bnsa\b|\b5g\s?nr\b/i, tech: 'nr_5g_3500' },
  { pattern: /enodeb|\benb\b|\blte\b|\b4g\b|\be-?utran\b/i, tech: 'lte_1800' },
  { pattern: /(?<![eg])nodeb|\bumts\b|wcdma|\bhspa\+?|\b3g\b|\brnc\b|\butran\b/i, tech: 'umts_2100' },
  { pattern: /\bbts\b|\bgsm\b|\b2g\b|\bbsc\b|\bgprs\b|\bgeran\b|\bbtse?\d/i, tech: 'gsm_900' },
  {
    pattern: /\brtn\b|\brtn\s?\d|mini-?link|wavence|9500\s?mpr|fibeair|\bip-?[25]0|alfo|zxmw|eclipse|\bwtm\b|\bctr\s?8|\bptp\s?\d|airfiber|microwave|hertzien|\bfh\b|\bodu\b|\bidu\b/i,
    tech: 'microwave_18ghz',
  },
];

/** Base-station hardware shared by several generations: access radio, generation unknown. */
const MULTI_RAT_HARDWARE = /\bbbu\b|\bbbu\s?\d|\brru\b|\brru\s?\d|\baau\b|\baau\s?\d|\brrh\b|baseband|\brbs\b|\brbs\s?\d|\bdbs\s?3900|\bbts\s?3900|flexi|airscale|zxsdr|zxran|station de base|base station|\bsite radio\b/i;

const CORE_FUNCTIONS = ['AMF', 'SMF', 'UPF', 'PCF', 'NRF', 'UDM', 'UDR', 'AUSF', 'NSSF', 'NEF', 'SCP', 'MME', 'SGW', 'PGW', 'SGSN', 'GGSN', 'HSS', 'PCRF', 'MSC', 'HLR'];
const CORE_IN_TEXT = new RegExp(`(?:^|[^A-Z])(${CORE_FUNCTIONS.join('|')})(?:[^A-Z]|$)`, 'i');
// In names the function is often glued to letters and digits (e.g. "APP-HDNNBOzjSMF006BHW-01AHW012")
const CORE_IN_NAME = new RegExp(`(${CORE_FUNCTIONS.join('|')})\\d{2,}`);
const OPTICAL = /dwdm|\bwdm\b|\botn\b|\bosn\s?\d|1830\s?pss|zxwm|zxone|\bfib(re|er)\b|\boptical\b|\boptique\b|\bsdh\b|\bolt\b|\bgpon\b/i;
const IP_ROUTER = /\brouter\b|\brouteur\b|ios[- ]xr|\basr\s?9\d{2,3}\b|\bncs\s?\d{3,4}\b|junos|\bmx\d{2,4}\b|zxr10|routeros|\bswitch\b|\bcommutateur\b/i;

/** Why a piece of equipment is not a radio system, or null. */
function outOfScopeFromText(text: string): string | null {
  const core = text.match(CORE_IN_TEXT)?.[1];
  if (core) return `cœur de réseau (${core.toUpperCase()})`;
  if (OPTICAL.test(text)) return 'transport optique (fibre, DWDM, SDH)';
  if (IP_ROUTER.test(text)) return 'routeur ou commutateur IP';
  return null;
}

function techFromText(text: string): TechPresetId | null {
  for (const r of TEXT_TECH_RULES) if (r.pattern.test(text)) return r.tech;
  return null;
}

const TECH_IDS = Object.keys(TECH_LABELS) as TechPresetId[];

/** Explicit technology value written in a column (same vocabulary as the CSV importer). */
function techFromHint(raw: string): TechPresetId | null {
  const s = raw.toLowerCase().trim();
  if ((TECH_IDS as string[]).includes(s)) return s as TechPresetId;
  return techFromText(s);
}

/** Technology from the carrier frequency. Access-radio bands are shared by generations: most likely one. */
function techFromFrequency(ghz: number): { tech: TechPresetId | null; out: string | null; note: string } | null {
  if (!Number.isFinite(ghz) || ghz <= 0) return null;
  if (ghz >= 150_000) return { tech: null, out: 'transport optique (porteuse ~190 THz)', note: 'porteuse optique' };
  if (ghz >= 0.38 && ghz <= 0.47) return { tech: 'tetra_400', out: null, note: 'bande 380-470 MHz : TETRA le plus probable' };
  if (ghz < 0.4) return null;
  if (ghz < 1.0) return { tech: 'gsm_900', out: null, note: 'bande 700-900 MHz : 2G (GSM 900) le plus probable, 4G/5G possibles' };
  if (ghz < 1.9) return { tech: 'lte_1800', out: null, note: 'bande 1800 MHz : 4G (LTE 1800) le plus probable, 2G possible' };
  if (ghz < 2.3) return { tech: 'umts_2100', out: null, note: 'bande 2100 MHz : 3G (UMTS) le plus probable, 4G possible' };
  if (ghz < 3.3) return { tech: 'lte_1800', out: null, note: 'bande 2,3-2,7 GHz : 4G (LTE)' };
  if (ghz < 6) return { tech: 'nr_5g_3500', out: null, note: 'bande 3,3-6 GHz : 5G NR' };
  if (ghz < 50) return { tech: 'microwave_18ghz', out: null, note: 'bande 6-50 GHz : faisceau hertzien' };
  if (ghz <= 100) return { tech: 'mmwave_60ghz', out: null, note: 'bande 50-100 GHz : mmWave / E-band' };
  return null;
}

function techFromNodeName(nodeId: string): TechPresetId | null {
  const s = nodeId.toUpperCase();
  if (/MMW|60G|(^|[^A-Z])E-?BAND/.test(s)) return 'mmwave_60ghz';
  if (/TETRA(?!POL)|(^|[^A-Z])TBS([^A-Z]|$)/.test(s)) return 'tetra_400';
  if (/GNB|GNODEB|5G|\bNR\b/.test(s)) return 'nr_5g_3500';
  if (/ENB|ENODEB|LTE|4G/.test(s)) return 'lte_1800';
  if (/NODEB|UMTS|WCDMA|3G|RNC/.test(s)) return 'umts_2100';
  if (/BTS|GSM|2G|BSC/.test(s)) return 'gsm_900';
  if (/\bFH\b|FH-|FH_|MW-|MW_|RTN|MINILINK/.test(s)) return 'microwave_18ghz';
  return null;
}

function outOfScopeFromName(nodeId: string): string | null {
  const s = nodeId.toUpperCase();
  const core = s.match(CORE_IN_NAME)?.[1];
  if (core) return `cœur de réseau (${core})`;
  if (/DWDM|OTN|-OPT|OPT-|FIBRE|FIBER/.test(s)) return 'transport optique (fibre, DWDM)';
  return null;
}

export function vendorFromOid(oid: string): { vendor: string; enterprise: number } | null {
  const m = oid.trim().replace(/^\./, '').match(/^1\.3\.6\.1\.4\.1\.(\d+)/);
  if (!m) return null;
  const n = Number(m[1]);
  const sig = VENDORS.find((v) => v.enterprise.includes(n));
  return sig ? { vendor: sig.vendor, enterprise: n } : null;
}

function vendorFromText(text: string): string | null {
  return VENDORS.find((v) => v.pattern.test(text))?.vendor ?? null;
}

export function nodeKey(nodeId: string): string {
  return nodeId.trim().toUpperCase();
}

/** Merge observations of the same node coming from several sheets or sources. */
function mergeObservations(list: NodeObservation[]): Map<string, NodeObservation> {
  const out = new Map<string, NodeObservation>();
  for (const o of list) {
    const key = nodeKey(o.node_id);
    if (!key) continue;
    const prev = out.get(key);
    if (!prev) {
      out.set(key, {
        ...o,
        node_id: o.node_id.trim(),
        measurement_rows: o.measurement_rows ?? 0,
        kpi_samples: o.kpi_samples ?? 0,
      });
      continue;
    }
    prev.measurement_rows = (prev.measurement_rows ?? 0) + (o.measurement_rows ?? 0);
    prev.kpi_samples = (prev.kpi_samples ?? 0) + (o.kpi_samples ?? 0);
    prev.ne_type ??= o.ne_type;
    prev.tech_hint ??= o.tech_hint;
    prev.frequency_ghz ??= o.frequency_ghz;
    prev.vendor ??= o.vendor;
    prev.model ??= o.model;
    prev.sys_descr ??= o.sys_descr;
    prev.sys_object_id ??= o.sys_object_id;
    prev.ip_address ??= o.ip_address;
  }
  return out;
}

export function detectEquipment(
  observations: NodeObservation[],
  alarms: AlarmEvent[] = []
): DetectedEquipment[] {
  const merged = mergeObservations([
    ...observations,
    // Equipment seen only in the alarm log still exists
    ...alarms.map((a) => ({ node_id: a.node_id })),
  ]);

  const alarmStats = new Map<string, { total: number; active: number }>();
  for (const a of alarms) {
    const k = nodeKey(a.node_id);
    const s = alarmStats.get(k) ?? { total: 0, active: 0 };
    s.total++;
    if (a.active) s.active++;
    alarmStats.set(k, s);
  }

  const result: DetectedEquipment[] = [];
  for (const [key, o] of merged) {
    const basis: string[] = [];
    let strong = 0; // identification from an authoritative field
    let medium = 0;

    // --- Vendor ---
    let vendor: string | null = null;
    if (o.sys_object_id) {
      const hit = vendorFromOid(o.sys_object_id);
      if (hit) {
        vendor = hit.vendor;
        basis.push(`sysObjectID ${o.sys_object_id.trim()} (entreprise IANA ${hit.enterprise}) → ${hit.vendor}`);
        strong++;
      }
    }
    if (!vendor && o.vendor?.trim()) {
      vendor = vendorFromText(o.vendor) ?? o.vendor.trim();
      basis.push(`colonne constructeur « ${o.vendor.trim()} »`);
      strong++;
    }
    for (const [label, text] of [
      ['sysDescr', o.sys_descr],
      ['modèle', o.model],
      ['type d’élément', o.ne_type],
    ] as const) {
      if (vendor || !text) continue;
      const v = vendorFromText(text);
      if (v) {
        vendor = v;
        basis.push(`${label} « ${text.trim()} » → ${v}`);
        medium++;
      }
    }

    // --- Technology, or why it is not a radio system ---
    let tech: TechPresetId | null = null;
    let techSource: DetectedEquipment['tech_source'] = null;
    let system: RadioSystem | null = null;
    let outOfScope: string | null = null;

    if (o.tech_hint) {
      tech = techFromHint(o.tech_hint);
      if (tech) {
        techSource = 'colonne';
        basis.push(`colonne technologie « ${o.tech_hint} » → ${TECH_LABELS[tech]}`);
        strong++;
      } else {
        outOfScope = outOfScopeFromText(o.tech_hint);
        if (outOfScope) basis.push(`colonne technologie « ${o.tech_hint} » → ${outOfScope}`);
      }
    }
    // The element type is checked before the model text: "5G ToC" on an SMF is not 5G radio
    if (!tech && !outOfScope && o.ne_type?.trim()) {
      outOfScope = outOfScopeFromText(o.ne_type);
      if (outOfScope) {
        basis.push(`type d’élément « ${o.ne_type.trim()} » → ${outOfScope}`);
        strong++;
      } else {
        tech = techFromText(o.ne_type);
        if (tech) {
          techSource = 'modèle';
          basis.push(`type d’élément « ${o.ne_type.trim()} » → ${TECH_LABELS[tech]}`);
          strong++;
        }
      }
    }
    const text = [o.model, o.sys_descr].filter(Boolean).join(' ');
    if (!tech && !outOfScope && text) {
      outOfScope = outOfScopeFromText(text);
      if (outOfScope) {
        basis.push(`modèle / sysDescr → ${outOfScope}`);
        medium++;
      } else {
        tech = techFromText(text);
        if (tech) {
          techSource = 'modèle';
          basis.push(`modèle / sysDescr → ${TECH_LABELS[tech]}`);
          medium++;
        } else if (MULTI_RAT_HARDWARE.test(text) || MULTI_RAT_HARDWARE.test(o.ne_type ?? '')) {
          system = 'acces_radio';
          basis.push('matériel de station de base multi-technologies : accès radio, génération à déterminer');
          medium++;
        }
      }
    }
    if (o.frequency_ghz !== undefined && !outOfScope) {
      const f = techFromFrequency(o.frequency_ghz);
      if (f?.out && !tech) {
        outOfScope = f.out;
        basis.push(`fréquence ${o.frequency_ghz} GHz → ${f.out}`);
        medium++;
      } else if (f?.tech && !tech) {
        tech = f.tech;
        techSource = 'fréquence';
        basis.push(`fréquence mesurée ${o.frequency_ghz} GHz → ${f.note}`);
        medium++;
      } else if (f?.tech && tech && f.tech !== tech && systemOf(f.tech) !== systemOf(tech)) {
        basis.push(`attention : la fréquence ${o.frequency_ghz} GHz suggère ${TECH_LABELS[f.tech]}, différent de ${TECH_LABELS[tech]}`);
      }
    }
    if (!tech && !outOfScope && !system) {
      outOfScope = outOfScopeFromName(o.node_id);
      if (outOfScope) {
        basis.push(`nom de l’équipement « ${o.node_id} » → ${outOfScope} (indice faible)`);
      } else {
        tech = techFromNodeName(o.node_id);
        if (tech) {
          techSource = 'nom';
          basis.push(`nom de l’équipement « ${o.node_id} » → ${TECH_LABELS[tech]} (indice faible)`);
        }
      }
    }
    if (tech) system = systemOf(tech);
    if (outOfScope) {
      tech = null;
      techSource = null;
      system = null;
      basis.push('hors périmètre : l’application ne supervise que les systèmes radio');
    } else if (!tech && !system) {
      basis.push('système radio non identifié : aucune colonne, aucun modèle ni fréquence exploitable');
    }
    if (!vendor) basis.push('constructeur non identifié');

    const stats = alarmStats.get(key) ?? { total: 0, active: 0 };
    result.push({
      node_id: o.node_id,
      vendor,
      model: o.model?.trim() || null,
      system,
      tech_type: tech,
      tech_source: techSource,
      out_of_scope: outOfScope,
      ip_address: o.ip_address?.trim() || null,
      detection_basis: basis,
      confidence: strong >= 2 || (strong >= 1 && medium >= 1) ? 'élevé' : strong + medium >= 1 ? 'moyen' : 'faible',
      measurement_rows: o.measurement_rows ?? 0,
      kpi_samples: o.kpi_samples ?? 0,
      alarm_count: stats.total,
      active_alarm_count: stats.active,
    });
  }

  return result.sort(
    (a, b) =>
      Number(Boolean(a.out_of_scope)) - Number(Boolean(b.out_of_scope)) ||
      b.active_alarm_count - a.active_alarm_count ||
      a.node_id.localeCompare(b.node_id)
  );
}

/** Keys of the equipment recognised as not radio (to be left out of the analyses). */
export function outOfScopeKeys(equipment: DetectedEquipment[]): Set<string> {
  return new Set(equipment.filter((e) => e.out_of_scope).map((e) => nodeKey(e.node_id)));
}

/**
 * Keep only the radio equipment's measurements and alarms. Out-of-scope equipment stays
 * in the inventory (shown as such) but never feeds the agents or the failure prediction.
 */
export function restrictToRadio<T extends { node_id: string }, U extends { node_id: string }>(
  equipment: DetectedEquipment[],
  entries: T[],
  alarms: U[]
): { entries: T[]; alarms: U[]; warning: string | null } {
  const out = outOfScopeKeys(equipment);
  if (out.size === 0) return { entries, alarms, warning: null };
  const keep = <V extends { node_id: string }>(rows: V[]) => rows.filter((r) => !out.has(nodeKey(r.node_id)));
  const kept = { entries: keep(entries), alarms: keep(alarms) };
  const names = equipment.filter((e) => e.out_of_scope).map((e) => e.node_id);
  const dropped = entries.length - kept.entries.length + (alarms.length - kept.alarms.length);
  return {
    ...kept,
    warning:
      `${out.size} équipement(s) hors périmètre radio exclu(s) de l’analyse (${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''})` +
      (dropped > 0 ? ` : ${dropped} ligne(s) de mesure ou d’alarme non utilisée(s).` : '.'),
  };
}

/** Observations from already-parsed measurement entries (CSV, JSON, syslog, remote API). */
export function observationsFromEntries(entries: EquipmentLogEntry[]): NodeObservation[] {
  const byNode = new Map<string, NodeObservation>();
  for (const e of entries) {
    const key = nodeKey(e.node_id);
    const o = byNode.get(key) ?? { node_id: e.node_id, measurement_rows: 0 };
    o.measurement_rows = (o.measurement_rows ?? 0) + 1;
    if (!o.tech_hint && e.tech_type && !(e.missing_fields ?? []).includes('tech_type')) o.tech_hint = e.tech_type;
    if (o.frequency_ghz === undefined && e.frequency_ghz !== undefined) o.frequency_ghz = e.frequency_ghz;
    byNode.set(key, o);
  }
  return Array.from(byNode.values());
}
