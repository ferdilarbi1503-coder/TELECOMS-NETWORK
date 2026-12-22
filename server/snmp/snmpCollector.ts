import snmp from 'net-snmp';
import type { AlarmEvent, EquipmentLogEntry, SnmpStatusResponse, SnmpTargetStatus } from '../../shared/types.js';
import type { NodeObservation } from '../agents/equipmentDetection.js';
import type { SnmpConfig, SnmpTargetConfig } from './snmpConfig.js';
import {
  createNetSnmpClient,
  pollTarget,
  toNetSnmpUser,
  type CounterSnapshot,
  type SnmpClient,
} from './snmpPoller.js';
import { applyClear, trapToAlarm, type TrapNotification } from './snmpTraps.js';

/** Equipments polled at the same time; the others wait their turn. */
const CONCURRENCY = 16;
const MAX_TRAP_ALARMS = 10_000;

export interface SnmpCycleResult {
  entries: EquipmentLogEntry[];
  observations: NodeObservation[];
}

export interface SnmpCollectorDeps {
  onCycle(result: SnmpCycleResult): void;
  onAlarm(alarm: AlarmEvent): void;
  /** linkUp received: clear the matching open alarms; returns how many were cleared. */
  onClear(clear: { node_id: string; if_index: number | null }, at: string): number;
  createClient?(target: SnmpTargetConfig): SnmpClient;
  log?(message: string): void;
}

interface TargetRuntime {
  config: SnmpTargetConfig;
  client: SnmpClient | null;
  prev: CounterSnapshot | null;
  status: SnmpTargetStatus;
}

export class SnmpCollector {
  private targets: TargetRuntime[];
  private timer: NodeJS.Timeout | null = null;
  private cycleRunning = false;
  /** Incremented by stop(): a cycle that ends after a stop is not reported. */
  private generation = 0;
  private receiver: { close(cb?: () => void): void } | null = null;
  private trapSeq = 0;
  private stats = {
    started_at: null as string | null,
    polls_done: 0,
    measurements_collected: 0,
    traps_received: 0,
    traps_rejected: 0,
    trap_error: null as string | null,
    trap_listening: false,
  };

  constructor(
    readonly config: SnmpConfig,
    private readonly deps: SnmpCollectorDeps
  ) {
    this.targets = config.targets.map((t) => ({
      config: t,
      client: null,
      prev: null,
      status: {
        host: t.host,
        port: t.port,
        version: t.version,
        node_id: t.node_id ?? t.host,
        sys_name: null,
        sys_descr: null,
        sys_object_id: null,
        last_poll_at: null,
        last_success_at: null,
        last_error: null,
        polls_ok: 0,
        polls_failed: 0,
        interfaces_counted: 0,
        last_values: {},
        custom_fields: t.metrics.map((m) => m.field),
      },
    }));
  }

  get running(): boolean {
    return this.timer !== null;
  }

  start(): void {
    if (this.timer) return;
    this.stats.started_at = new Date().toISOString();
    if (this.config.traps.enabled) this.startReceiver();
    this.timer = setInterval(() => void this.runCycle(), this.config.poll_interval_sec * 1000);
    void this.runCycle();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.generation++;
    for (const t of this.targets) {
      t.client?.close();
      t.client = null;
      t.prev = null;
    }
    if (this.receiver) {
      try {
        this.receiver.close();
      } catch {
        // socket already closed
      }
    }
    this.receiver = null;
    this.stats.trap_listening = false;
  }

  /** Node name for a trap sender: the configured equipment at that address, else the address. */
  resolveNode(address: string | null): string {
    if (!address) return 'inconnu';
    const t = this.targets.find((x) => x.config.host === address);
    return t ? t.status.node_id : address;
  }

  async runCycle(): Promise<void> {
    if (this.cycleRunning) return; // a slow cycle is never doubled
    this.cycleRunning = true;
    const gen = this.generation;
    try {
      const entries: EquipmentLogEntry[] = [];
      const observations: NodeObservation[] = [];
      let next = 0;
      const worker = async () => {
        while (next < this.targets.length) {
          const t = this.targets[next++];
          const r = await this.pollOne(t);
          if (r?.entry) entries.push(r.entry);
          if (r) observations.push(r.observation);
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, this.targets.length) }, worker));
      if (gen !== this.generation) return;
      this.stats.polls_done++;
      this.stats.measurements_collected += entries.length;
      this.deps.onCycle({ entries, observations });
    } finally {
      this.cycleRunning = false;
    }
  }

  private async pollOne(t: TargetRuntime) {
    const now = Date.now();
    t.status.last_poll_at = new Date(now).toISOString();
    try {
      t.client ??= this.deps.createClient ? this.deps.createClient(t.config) : createNetSnmpClient(t.config, this.config);
      const r = await pollTarget(t.client, t.config, t.prev, now);
      t.prev = r.snapshot;
      Object.assign(t.status, {
        node_id: r.node_id,
        sys_name: r.sys_name,
        sys_descr: r.sys_descr,
        sys_object_id: r.sys_object_id,
        last_success_at: t.status.last_poll_at,
        last_error: r.warnings.length ? r.warnings.join(' ') : null,
        interfaces_counted: r.interfaces.length,
        last_values: r.values,
      });
      t.status.polls_ok++;
      return r;
    } catch (err) {
      t.status.polls_failed++;
      t.status.last_error = describeError(err);
      // A new session is opened at the next poll (address change, socket error…)
      t.client?.close();
      t.client = null;
      return null;
    }
  }

  private startReceiver(): void {
    const { traps } = this.config;
    try {
      const receiver = snmp.createReceiver(
        {
          port: traps.port,
          address: traps.address ?? null,
          disableAuthorization: false,
          transport: traps.address?.includes(':') ? 'udp6' : 'udp4',
        },
        (error: Error | null, notification: TrapNotification | null) => {
          if (error || !notification) {
            this.stats.traps_rejected++;
            if (error && /EADDRINUSE|EACCES/.test(String((error as NodeJS.ErrnoException).code ?? error.message))) {
              this.stats.trap_error = portError(traps.port, error);
              this.stats.trap_listening = false;
            }
            return;
          }
          this.handleTrap(notification);
        }
      );
      const auth = receiver.getAuthorizer();
      for (const c of traps.communities) auth.addCommunity(c);
      for (const u of traps.users) auth.addUser(toNetSnmpUser(u));
      this.receiver = receiver;
      this.stats.trap_listening = true;
      this.stats.trap_error = null;
    } catch (err) {
      this.stats.trap_error = portError(traps.port, err as Error);
      this.stats.trap_listening = false;
    }
  }

  handleTrap(notification: TrapNotification): void {
    const conv = trapToAlarm(notification, (a) => this.resolveNode(a), ++this.trapSeq);
    if (!conv) {
      this.stats.traps_rejected++;
      return;
    }
    this.stats.traps_received++;
    if (conv.clears) this.deps.onClear(conv.clears, conv.alarm.raised_at);
    this.deps.onAlarm(conv.alarm);
  }

  status(configPath: string): SnmpStatusResponse {
    return {
      configured: true,
      config_path: configPath,
      config_error: null,
      running: this.running,
      poll_interval_sec: this.config.poll_interval_sec,
      started_at: this.stats.started_at,
      polls_done: this.stats.polls_done,
      measurements_collected: this.stats.measurements_collected,
      analysis_runs: 0,
      last_analysis_at: null,
      targets: this.targets.map((t) => ({ ...t.status, last_values: { ...t.status.last_values } })),
      traps: {
        enabled: this.config.traps.enabled,
        listening: this.stats.trap_listening,
        port: this.config.traps.port,
        received: this.stats.traps_received,
        rejected: this.stats.traps_rejected,
        last_error: this.stats.trap_error,
      },
    };
  }
}

/** Alarms kept in memory: the oldest cleared ones go first. */
export function pushAlarm(alarms: AlarmEvent[], alarm: AlarmEvent): void {
  alarms.push(alarm);
  if (alarms.length <= MAX_TRAP_ALARMS) return;
  const idx = alarms.findIndex((a) => !a.active);
  alarms.splice(idx >= 0 ? idx : 0, 1);
}

export { applyClear };

function describeError(err: unknown): string {
  const e = err as Error & { name?: string; code?: string };
  if (e?.name === 'RequestTimedOutError') return 'Pas de réponse (délai dépassé) : équipement injoignable, port UDP filtré ou communauté/utilisateur refusé.';
  if (e?.code === 'ENOTFOUND' || e?.code === 'EAI_AGAIN') return 'Nom d’hôte introuvable.';
  if (e?.name === 'ResponseInvalidError') return `Réponse SNMP invalide : ${e.message}`;
  if (e?.name === 'RequestFailedError') return `Requête refusée par l’équipement : ${e.message}`;
  return e?.message ? `Erreur SNMP : ${e.message}` : 'Erreur SNMP inconnue.';
}

function portError(port: number, err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EACCES') return `Port UDP ${port} refusé : sous Linux, les ports < 1024 demandent des droits administrateur. Utilisez par exemple 1162.`;
  if (code === 'EADDRINUSE') return `Port UDP ${port} déjà utilisé (service SNMP Trap de Windows ou autre récepteur ?).`;
  return `Récepteur de traps indisponible : ${err.message}`;
}
