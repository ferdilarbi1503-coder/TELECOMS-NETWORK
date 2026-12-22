import type {
  AlarmEvent,
  DetectedEquipment,
  EquipmentLogEntry,
  TechPresetId,
} from '../../shared/types.js';

/**
 * Automatic identification of the network equipment.
 *
 * This is rule-based and deterministic: vendor signatures in sysDescr / model
 * names, IANA private enterprise numbers in sysObjectID, and frequency bands.
 * It is not a learned model; the same inputs always give the same answer, and
 * every clue used is listed in `detection_basis`.
 */
export const DETECTION_METHOD =
  'Identification par règles déterministes : signatures constructeur (sysDescr, modèle), numéros d’entreprise IANA dans le sysObjectID (1.3.6.1.4.1.<n>), plages de fréquence, fonctions de cœur de réseau (SMF, AMF, MME…) et nom de l’équipement. Ce n’est pas un modèle d’apprentissage : chaque indice utilisé est affiché.';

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
  /** Network-element type column (e.g. "SMF", "AMF", "RTN 950"). */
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
  { vendor: 'Huawei', enterprise: [2011], pattern: /huawei|华为|optix|\brtn\s?-?\d{3}|\bosn\s?\d{3,4}/i },
  { vendor: 'Ericsson', enterprise: [193], pattern: /ericsson|爱立信|mini-?link|\brouter\s?6\d{3}\b/i },
  {
    vendor: 'Nokia (Alcatel-Lucent)',
    enterprise: [637, 94],
    pattern: /nokia|诺基亚|上海贝尔|alcatel|wavence|9500\s?mpr|1830\s?pss|\b77[05]0\b|\b7705\b/i,
  },
  { vendor: 'Ceragon', enterprise: [2281], pattern: /ceragon|fibeair|\bip-?[25]0[a-z]?\b/i },
  { vendor: 'SIAE Microelettronica', enterprise: [3373], pattern: /\bsiae\b|alfo\s?plus|alfo\+/i },
  { vendor: 'ZTE', enterprise: [3902], pattern: /\bzte\b|中兴|zxmw|zxctn|zxr10|zxone/i },
  { vendor: 'Aviat Networks', enterprise: [2509], pattern: /aviat|harris\s*stratex|\beclipse\b|\bwtm\s?\d{4}|\bctr\s?8\d{3}/i },
  { vendor: 'Cambium Networks', enterprise: [17713], pattern: /cambium|\bptp\s?\d{3}\b/i },
  { vendor: 'Cisco', enterprise: [9], pattern: /cisco|ios[- ]xr|\basr\s?9\d{2,3}\b|\bncs\s?\d{3,4}\b/i },
  { vendor: 'Juniper Networks', enterprise: [2636], pattern: /juniper|junos|\bmx\d{2,4}\b|\bacx\d{3,4}\b/i },
  { vendor: 'MikroTik', enterprise: [14988], pattern: /mikrotik|routeros/i },
  { vendor: 'Ubiquiti', enterprise: [41112], pattern: /ubiquiti|airfiber|airmax/i },
];

const TECH_LABELS: Record<TechPresetId, string> = {
  microwave_18ghz: 'faisceau hertzien',
  fiber_dwdm: 'fibre / DWDM',
  nr_5g_3500: 'radio 5G NR',
  mmwave_60ghz: 'mmWave',
};

const MODEL_TECH_RULES: { pattern: RegExp; tech: TechPresetId }[] = [
  { pattern: /dwdm|\bwdm\b|\botn\b|\bosn\s?\d|1830\s?pss|zxwm|zxone|\bfib(re|er)\b|\boptical\b/i, tech: 'fiber_dwdm' },
  { pattern: /gnodeb|\bgnb\b|\bbbu\b|\baau\b|\brru\b|baseband|\b5g\b|\bnr\b/i, tech: 'nr_5g_3500' },
  { pattern: /e-?band|\b(70|80)\s?ghz\b|\bv-?band\b|60\s?ghz|mmw/i, tech: 'mmwave_60ghz' },
  {
    pattern: /\brtn\b|\brtn\s?\d|mini-?link|wavence|9500\s?mpr|fibeair|\bip-?[25]0|alfo|zxmw|eclipse|\bwtm\b|\bctr\s?8|\bptp\s?\d|airfiber|microwave|hertzien|\bfh\b|\bodu\b|\bidu\b/i,
    tech: 'microwave_18ghz',
  },
];

/**
 * 4G/5G core network functions. They carry signalling and sessions, not a radio or
 * transport link: no link budget applies, so no radio technology is assigned to them.
 */
const CORE_FUNCTIONS = ['AMF', 'SMF', 'UPF', 'PCF', 'NRF', 'UDM', 'UDR', 'AUSF', 'NSSF', 'NEF', 'SCP', 'MME', 'SGW', 'PGW', 'SGSN', 'GGSN', 'HSS', 'PCRF'];
const CORE_IN_TEXT = new RegExp(`(?:^|[^A-Z])(${CORE_FUNCTIONS.join('|')})(?:[^A-Z]|$)`, 'i');
// In names the function is often glued to letters and digits (e.g. "APP-HDNNBOzjSMF006BHW-01AHW012")
const CORE_IN_NAME = new RegExp(`(${CORE_FUNCTIONS.join('|')})\\d{2,}`);

function coreFunctionFromText(text: string): string | null {
  return text.match(CORE_IN_TEXT)?.[1]?.toUpperCase() ?? null;
}

function techFromText(text: string): TechPresetId | null {
  for (const r of MODEL_TECH_RULES) if (r.pattern.test(text)) return r.tech;
  return null;
}

/** Explicit technology value written in a column (same vocabulary as the CSV importer). */
function techFromHint(raw: string): TechPresetId | null {
  const s = raw.toLowerCase();
  if (s === 'microwave_18ghz' || s === 'fiber_dwdm' || s === 'nr_5g_3500' || s === 'mmwave_60ghz') return s;
  return techFromText(s);
}

function techFromFrequency(ghz: number): TechPresetId | null {
  if (!Number.isFinite(ghz) || ghz <= 0) return null;
  if (ghz >= 150_000) return 'fiber_dwdm'; // optical carriers, ~190 THz
  if (ghz < 6) return 'nr_5g_3500';
  if (ghz < 50) return 'microwave_18ghz';
  if (ghz <= 100) return 'mmwave_60ghz';
  return null;
}

function techFromNodeName(nodeId: string): TechPresetId | null {
  const s = nodeId.toUpperCase();
  if (/DWDM|OTN|OPT|FIB/.test(s)) return 'fiber_dwdm';
  if (/GNB|5G|\bNR\b/.test(s)) return 'nr_5g_3500';
  if (/MMW|60G|EBAND/.test(s)) return 'mmwave_60ghz';
  if (/\bFH\b|FH-|MW-|MW_|RTN|MINILINK/.test(s)) return 'microwave_18ghz';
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
    if (!vendor && o.sys_descr) {
      const v = vendorFromText(o.sys_descr);
      if (v) {
        vendor = v;
        basis.push(`signature dans le sysDescr → ${v}`);
        medium++;
      }
    }
    if (!vendor && o.model) {
      const v = vendorFromText(o.model);
      if (v) {
        vendor = v;
        basis.push(`modèle « ${o.model.trim()} » → ${v}`);
        medium++;
      }
    }

    // --- Technology ---
    let tech: TechPresetId | null = null;
    let techSource: DetectedEquipment['tech_source'] = null;
    if (o.tech_hint) {
      tech = techFromHint(o.tech_hint);
      if (tech) {
        techSource = 'colonne';
        basis.push(`colonne technologie « ${o.tech_hint} » → ${TECH_LABELS[tech]}`);
        strong++;
      }
    }
    // --- Core-network function (checked before the model text: "5G ToC" on an SMF is not 5G radio) ---
    let coreFunction: string | null = null;
    if (!tech && o.ne_type?.trim()) {
      coreFunction = coreFunctionFromText(o.ne_type);
      if (coreFunction) {
        basis.push(`colonne type d’élément « ${o.ne_type.trim()} » → fonction de cœur de réseau ${coreFunction}`);
        strong++;
      }
    }
    if (!tech && !coreFunction) {
      const text = [o.model, o.sys_descr].filter(Boolean).join(' ');
      coreFunction = text ? coreFunctionFromText(text) : null;
      if (coreFunction) {
        basis.push(`modèle / sysDescr → fonction de cœur de réseau ${coreFunction}`);
        medium++;
      }
    }
    if (coreFunction) {
      basis.push('cœur de réseau : pas de liaison radio ni transport, aucune technologie radio attribuée');
    }

    if (!tech && !coreFunction) {
      const text = [o.model, o.sys_descr, o.ne_type].filter(Boolean).join(' ');
      tech = text ? techFromText(text) : null;
      if (tech) {
        techSource = 'modèle';
        basis.push(`modèle / sysDescr → ${TECH_LABELS[tech]}`);
        medium++;
      }
    }
    if (!vendor && o.ne_type) {
      const v = vendorFromText(o.ne_type);
      if (v) {
        vendor = v;
        basis.push(`type d’élément « ${o.ne_type.trim()} » → ${v}`);
        medium++;
      }
    }
    if (o.frequency_ghz !== undefined && !coreFunction) {
      const fTech = techFromFrequency(o.frequency_ghz);
      if (!tech && fTech) {
        tech = fTech;
        techSource = 'fréquence';
        basis.push(`fréquence mesurée ${o.frequency_ghz} GHz → ${TECH_LABELS[fTech]}`);
        medium++;
      } else if (tech && fTech && fTech !== tech) {
        basis.push(
          `attention : la fréquence ${o.frequency_ghz} GHz suggère ${TECH_LABELS[fTech]}, différent de ${TECH_LABELS[tech]}`
        );
      }
    }
    if (!tech && !coreFunction) {
      const nameCore = o.node_id.toUpperCase().match(CORE_IN_NAME)?.[1] ?? null;
      if (nameCore) {
        coreFunction = nameCore;
        basis.push(`nom de l’équipement « ${o.node_id} » → fonction de cœur de réseau ${nameCore} (indice faible)`);
      } else {
        tech = techFromNodeName(o.node_id);
        if (tech) techSource = 'nom';
        if (tech) basis.push(`nom de l’équipement « ${o.node_id} » → ${TECH_LABELS[tech]} (indice faible)`);
      }
    }
    if (!tech && !coreFunction) {
      basis.push('technologie non identifiée : aucune colonne, aucun modèle ni fréquence exploitable');
    }
    if (!vendor) basis.push('constructeur non identifié');

    const stats = alarmStats.get(key) ?? { total: 0, active: 0 };
    result.push({
      node_id: o.node_id,
      vendor,
      model: o.model?.trim() || null,
      tech_type: tech,
      tech_source: techSource,
      network_function: coreFunction,
      ip_address: o.ip_address?.trim() || null,
      detection_basis: basis,
      confidence: strong >= 2 || (strong >= 1 && medium >= 1) ? 'élevé' : strong + medium >= 1 ? 'moyen' : 'faible',
      measurement_rows: o.measurement_rows ?? 0,
      kpi_samples: o.kpi_samples ?? 0,
      alarm_count: stats.total,
      active_alarm_count: stats.active,
    });
  }

  return result.sort((a, b) => b.active_alarm_count - a.active_alarm_count || a.node_id.localeCompare(b.node_id));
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
