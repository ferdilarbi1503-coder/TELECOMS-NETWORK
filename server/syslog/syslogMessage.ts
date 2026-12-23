import type { AlarmEvent, AlarmSeverity, SecurityEvent } from '../../shared/types.js';
import { securityEventFromMessage } from '../agents/securityLog.js';

/**
 * One syslog message as received from an equipment (RFC 5424, RFC 3164, or a bare
 * "<PRI>text" line), and what the application makes of it: a security event, an
 * alarm when its severity is high enough, or nothing.
 */

export const SEVERITY_NAMES = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'] as const;

export interface ParsedSyslog {
  /** 0 emerg … 7 debug; null without a <PRI> header. */
  severity: number | null;
  facility: number | null;
  /** Time of the message: the equipment's if it carries a time zone and is consistent, else the reception time. */
  timestamp: string;
  device_time: boolean;
  /** Hostname written by the equipment, if any. */
  host: string | null;
  /** Program or tag (sshd, cfgmgr…), if any. */
  app: string | null;
  message: string;
}

const MAX_CLOCK_SKEW_MS = 24 * 3600 * 1000;
const RE_5424 = /^<(\d{1,3})>1 (\S+) (\S+) (\S+) (\S+) (\S+) (-|(?:\[(?:[^\]\\"]|\\.|"(?:[^"\\]|\\.)*")*\])+)(?: ([\s\S]*))?$/;
const RE_ISO = /^<(\d{1,3})>(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?) ([\s\S]*)$/;
const RE_3164 = /^<(\d{1,3})>([A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2}) ([\s\S]*)$/;
const RE_PRI = /^<(\d{1,3})>([\s\S]*)$/;

function deviceTime(raw: string, receivedAt: Date): string | null {
  if (raw === '-' || !/(Z|[+-]\d{2}:?\d{2})$/.test(raw)) return null;
  const t = Date.parse(raw);
  if (!Number.isFinite(t) || Math.abs(t - receivedAt.getTime()) > MAX_CLOCK_SKEW_MS) return null;
  return new Date(t).toISOString();
}

/** "sshd[812]: Failed password…" → sshd */
function tagOf(text: string): string | null {
  const m = text.match(/^([A-Za-z0-9_./-]{1,48})(?:\[\d+\])?:/);
  return m ? m[1] : null;
}

function nil(v: string | undefined): string | null {
  return v === undefined || v === '-' ? null : v;
}

export function parseSyslogMessage(raw: string, receivedAt: Date = new Date()): ParsedSyslog {
  const text = raw.replace(/^\uFEFF/, '').replace(/[\r\n\0]+$/, '');
  const received = receivedAt.toISOString();
  const pri = (p: string) => {
    const n = Number(p);
    return n <= 191 ? { facility: Math.floor(n / 8), severity: n % 8 } : { facility: null, severity: null };
  };

  let m = text.match(RE_5424);
  if (m) {
    const t = deviceTime(m[2], receivedAt);
    return {
      ...pri(m[1]),
      timestamp: t ?? received,
      device_time: t !== null,
      host: nil(m[3]),
      app: nil(m[4]),
      message: (m[8] ?? '').replace(/^\uFEFF/, '').trim(),
    };
  }
  m = text.match(RE_ISO);
  if (m) {
    const t = deviceTime(m[2], receivedAt);
    const [first, ...rest] = m[3].split(' ');
    const isTag = /:$|\[\d+\]/.test(first);
    const message = (isTag ? m[3] : rest.join(' ')).trim();
    return { ...pri(m[1]), timestamp: t ?? received, device_time: t !== null, host: isTag ? null : first, app: tagOf(message), message };
  }
  m = text.match(RE_3164);
  if (m) {
    // RFC 3164 has neither year nor time zone: the reception time is used
    const [first, ...rest] = m[3].split(' ');
    const isTag = /:$|\[\d+\]/.test(first);
    const message = (isTag ? m[3] : rest.join(' ')).trim();
    return { ...pri(m[1]), timestamp: received, device_time: false, host: isTag ? null : first, app: tagOf(message), message };
  }
  m = text.match(RE_PRI);
  if (m) {
    const message = m[2].trim();
    return { ...pri(m[1]), timestamp: received, device_time: false, host: null, app: tagOf(message), message };
  }
  return { severity: null, facility: null, timestamp: received, device_time: false, host: null, app: tagOf(text), message: text.trim() };
}

function alarmSeverity(sev: number): AlarmSeverity {
  if (sev <= 2) return 'critical';
  if (sev === 3) return 'major';
  if (sev === 4) return 'warning';
  return 'info';
}

export interface SyslogConversion {
  security: SecurityEvent | null;
  alarm: AlarmEvent | null;
}

/**
 * A security message becomes a security event only (not also an alarm, which would
 * count it twice); another message becomes an alarm when its severity is at most
 * `alarmMaxSeverity`. Whether a syslog alarm interrupts traffic is not known.
 */
export function syslogToEvents(
  m: ParsedSyslog,
  nodeId: string,
  sourceAddress: string,
  alarmMaxSeverity: number,
  seq: number
): SyslogConversion {
  const security = securityEventFromMessage(m.timestamp, nodeId, m.message, 'syslog');
  if (security) return { security, alarm: null };
  if (m.severity === null || m.severity > alarmMaxSeverity || !m.message) return { security: null, alarm: null };
  return {
    security: null,
    alarm: {
      id: `syslog-${seq}`,
      node_id: nodeId,
      raised_at: m.timestamp,
      cleared_at: null,
      active: true,
      code: `SYSLOG_${SEVERITY_NAMES[m.severity].toUpperCase()}${m.app ? `:${m.app}` : ''}`,
      description: m.message.slice(0, 300),
      severity: alarmSeverity(m.severity),
      service_affecting: false,
      source: `syslog de ${sourceAddress}`,
    },
  };
}
