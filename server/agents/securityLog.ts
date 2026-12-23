import type { AlarmEvent, SecurityEvent, SecurityEventKind } from '../../shared/types.js';

/**
 * Security events read from equipment logs (syslog RFC 3164 / 5424, lines starting
 * with an ISO date, or CSV with time, host and message columns) and from the alarms
 * and SNMP traps already collected. Only lines that match a security pattern are kept.
 */

const IPV4 = /\b((?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3})\b/;

const PATTERNS: { kind: SecurityEventKind; re: RegExp }[] = [
  { kind: 'physical_intrusion', re: /door\s*(open|alarm)|porte\s*(ouverte|du\s*site|d[’']armoire)|intrusion|cabinet\s*(open|door)|shelter\s*(open|door)|tamper/i },
  { kind: 'snmp_auth_failure', re: /snmp.*(auth\w*\s*fail|bad\s*community|community.*(invalid|wrong|refus))|authenticationfailure|\bauth_failure\b/i },
  {
    kind: 'auth_failure',
    re: /failed\s*password|authentication\s*fail|login\s*fail|invalid\s*user|bad\s*password|access\s*denied\s*for|échec\s*(de\s*)?(la\s*)?(connexion|authentification)|login_failed/i,
  },
  { kind: 'auth_success', re: /accepted\s*(password|publickey|keyboard)|login\s*success|session\s*opened\s*for|connexion\s*réussie|login_success|logged\s*in/i },
  {
    kind: 'config_change',
    re: /config(uration)?\s*(changed|modified|saved|committed|change)|configured\s*from|%sys-5-config|commit\s*complete|parameter\s*(changed|modified|set)|modification\s*de\s*(la\s*)?configuration|config_change/i,
  },
  { kind: 'restart', re: /reboot|restart|cold\s*start|warm\s*start|redémarr|system\s*boot|cold_start|warm_start/i },
];

const RADIO_PARAMETER = /tx.?power|puissance|frequen|fréquence|channel|canal|tilt|azimut|earfcn|arfcn|bandwidth|largeur\s*de\s*bande|\bpci\b/i;

export function classifySecurityText(text: string): SecurityEventKind | null {
  for (const p of PATTERNS) if (p.re.test(text)) return p.kind;
  return null;
}

function userOf(text: string): string | null {
  const m =
    text.match(/invalid\s*user\s+([\w.@-]+)/i) ??
    text.match(/\buser[=:\s]+([\w.@-]+)/i) ??
    text.match(/\bfor\s+([\w.@-]+)\s+from\b/i) ??
    text.match(/\bby\s+([\w.@-]+)/i) ??
    text.match(/\bpar\s+([\w.@-]+)/i);
  return m ? m[1] : null;
}

/** Security event of one log message, or null when the message is not security-related. */
export function securityEventFromMessage(
  timestamp: string,
  host: string,
  message: string,
  origin: SecurityEvent['origin']
): SecurityEvent | null {
  const kind = classifySecurityText(message);
  if (!kind) return null;
  return {
    timestamp,
    node_id: host.replace(/[:,]$/, '').trim(),
    kind,
    source_ip: message.match(IPV4)?.[1] ?? null,
    user: kind === 'restart' || kind === 'physical_intrusion' ? null : userOf(message),
    radio_parameter: kind === 'config_change' && RADIO_PARAMETER.test(message),
    message: message.trim().slice(0, 300),
    origin,
  };
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoOf(raw: string): string | null {
  // A date without a time zone is read as UTC
  const withZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`;
  const t = Date.parse(withZone.replace(' ', 'T'));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export interface SecurityParseResult {
  events: SecurityEvent[];
  /** Lines read but not security-related, or not understood. */
  skipped: number;
  warnings: string[];
}

export function parseSecurityLog(content: string, now: Date = new Date()): SecurityParseResult {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  const events: SecurityEvent[] = [];
  let skipped = 0;
  let unreadable = 0;

  // CSV with a header: time, host and message columns
  const header = lines[0]?.replace(/^\uFEFF/, '') ?? '';
  const sep = header.includes('\t') ? '\t' : header.split(';').length > header.split(',').length ? ';' : ',';
  const cols = header.split(sep).map((c) => c.trim().replace(/^["']|["']$/g, '').toLowerCase());
  const col = (re: RegExp) => cols.findIndex((c) => re.test(c));
  const tCol = col(/^(timestamp|time|date|datetime|horodatage|heure)$/);
  const hCol = col(/^(host|hostname|node|node_?id|equipment|equipement|équipement|device|source_?host|site)$/);
  const mCol = col(/^(message|msg|event|evenement|événement|description|text|texte|log)$/);
  if (cols.length >= 3 && tCol >= 0 && hCol >= 0 && mCol >= 0) {
    for (const line of lines.slice(1)) {
      const v = line.split(sep).map((x) => x.trim().replace(/^["']|["']$/g, ''));
      const ts = isoOf(v[tCol] ?? '');
      if (!ts || !v[hCol]) {
        unreadable++;
        continue;
      }
      const e = securityEventFromMessage(ts, v[hCol], v.slice(mCol).join(sep), 'journal');
      if (e) events.push(e);
      else skipped++;
    }
  } else {
    for (const line of lines) {
      let ts: string | null = null;
      let host = '';
      let msg = '';
      const r5424 = line.match(/^<\d{1,3}>1\s+(\S+)\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(?:-|\[.*?\])\s*(.*)$/);
      const iso = line.match(/^(?:<\d{1,3}>)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(\S+)\s+(.*)$/);
      const r3164 = line.match(/^(?:<\d{1,3}>)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}:\d{2}:\d{2})\s+(\S+)\s+(.*)$/);
      if (r5424) {
        ts = isoOf(r5424[1]);
        host = r5424[2];
        msg = r5424[3];
      } else if (iso) {
        ts = isoOf(iso[1]);
        host = iso[2];
        msg = iso[3];
      } else if (r3164) {
        // RFC 3164 has no year: the most recent date not after now
        const month = MONTHS.indexOf(r3164[1].toLowerCase());
        if (month >= 0) {
          const [hh, mm, ss] = r3164[3].split(':').map(Number);
          let d = Date.UTC(now.getUTCFullYear(), month, Number(r3164[2]), hh, mm, ss);
          if (d > now.getTime() + 86_400_000) d = Date.UTC(now.getUTCFullYear() - 1, month, Number(r3164[2]), hh, mm, ss);
          ts = new Date(d).toISOString();
        }
        host = r3164[4];
        msg = r3164[5];
      }
      if (!ts || !host) {
        unreadable++;
        continue;
      }
      const e = securityEventFromMessage(ts, host, msg, 'journal');
      if (e) events.push(e);
      else skipped++;
    }
  }

  const warnings: string[] = [];
  if (unreadable > 0) warnings.push(`${unreadable} ligne(s) sans date ou sans équipement reconnus (formats : syslog RFC 3164 / 5424, date ISO en tête, ou CSV horodatage / équipement / message).`);
  if (skipped > 0) warnings.push(`${skipped} ligne(s) sans événement de sécurité ignorée(s).`);
  if (lines.some((l) => /^(?:<\d{1,3}>)?[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:/.test(l))) {
    warnings.push('Dates syslog RFC 3164 sans année ni fuseau : lues comme UTC, année la plus récente.');
  }
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  return { events, skipped: skipped + unreadable, warnings };
}

/** Security events found in the alarms and SNMP traps already collected. */
export function securityEventsFromAlarms(alarms: AlarmEvent[]): SecurityEvent[] {
  const out: SecurityEvent[] = [];
  for (const a of alarms) {
    const trap = a.source.startsWith('trap SNMP');
    const text = `${a.code} ${a.description}`;
    const kind: SecurityEventKind | null =
      a.code === 'AUTH_FAILURE'
        ? 'snmp_auth_failure'
        : a.code === 'COLD_START' || a.code === 'WARM_START'
          ? 'restart'
          : classifySecurityText(text);
    if (!kind) continue;
    out.push({
      timestamp: a.raised_at,
      node_id: a.node_id,
      kind,
      source_ip: kind === 'snmp_auth_failure' ? null : (a.description.match(IPV4)?.[1] ?? null),
      user: null,
      radio_parameter: kind === 'config_change' && RADIO_PARAMETER.test(text),
      message: a.description || a.code,
      origin: trap ? 'trap SNMP' : 'alarme',
    });
  }
  return out;
}

/**
 * Synthetic security log for the built-in sample (RFC 5424 lines), on the day before
 * the last measurement. Addresses come from the documentation ranges (RFC 5737).
 */
export function sampleSecurityLog(lastMeasurement: string): string {
  const day = new Date(Date.parse(lastMeasurement.slice(0, 10) + 'T00:00:00Z') - 86_400_000);
  const at = (h: number, m: number, s = 0) => new Date(day.getTime() + ((h * 60 + m) * 60 + s) * 1000).toISOString();
  const line = (ts: string, host: string, app: string, msg: string) => `<38>1 ${ts} ${host} ${app} - - - ${msg}`;
  const out: string[] = [];
  // Routine work by the NOC during the day
  out.push(line(at(9, 12), 'ENB-4G-01', 'sshd', 'Accepted password for noc_ops from 10.20.0.15 port 50122 ssh2'));
  out.push(line(at(9, 20), 'ENB-4G-01', 'cfgmgr', 'Configuration changed by noc_ops: electrical tilt 4 -> 5 deg (ticket CHG-1042)'));
  // Password guessing at night on a 5G cell, then a successful login and a power change
  for (let i = 0; i < 12; i++) out.push(line(at(2, 10, i * 30), 'GNB-5G-01', 'sshd', `Failed password for admin from 203.0.113.45 port ${41000 + i} ssh2`));
  out.push(line(at(2, 17), 'GNB-5G-01', 'sshd', 'Accepted password for admin from 203.0.113.45 port 41020 ssh2'));
  out.push(line(at(2, 21), 'GNB-5G-01', 'cfgmgr', 'Configuration changed by admin: tx-power 43 -> 49 dBm'));
  // Site door opened at night
  out.push(line(at(3, 40), 'BTS-2G-01', 'site-ctrl', 'Door open alarm on site cabinet (contact 1)'));
  // Two unplanned restarts of the same NodeB
  out.push(line(at(11, 5), 'NODEB-3G-01', 'kernel', 'System restarted (cold start)'));
  out.push(line(at(15, 30), 'NODEB-3G-01', 'kernel', 'System restarted (cold start)'));
  // A few mistyped passwords
  for (let i = 0; i < 3; i++) out.push(line(at(13, i * 2), 'MMW-LINK-01', 'sshd', `Failed password for root from 198.51.100.23 port ${52000 + i} ssh2`));
  // SNMP requests with a wrong community
  for (let i = 0; i < 6; i++) out.push(line(at(16, i * 10), 'FH-RABAT-01', 'snmpd', 'SNMP authentication failure: bad community from 192.0.2.77'));
  return out.join('\n');
}
