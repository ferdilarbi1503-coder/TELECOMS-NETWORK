import dgram from 'node:dgram';
import net from 'node:net';
import type { SyslogTransportStatus } from '../../shared/types.js';
import { matchSource, normalizeAddress, type SyslogConfig } from './syslogConfig.js';
import { parseSyslogMessage, type ParsedSyslog } from './syslogMessage.js';

/**
 * Syslog receiver: UDP (RFC 5426) and TCP (RFC 6587, octet counting or one message
 * per line). Only the addresses listed in the configuration are accepted; the
 * others are counted and dropped. Nothing is ever sent back to the equipment.
 */

export interface ReceivedSyslog extends ParsedSyslog {
  source_address: string;
  /** Configured name for the address, else the syslog hostname, else the address. */
  node_id: string;
  transport: 'udp' | 'tcp';
}

export interface SyslogReceiverHandlers {
  onMessage: (m: ReceivedSyslog) => void;
}

/** Longest message accepted (RFC 5426 allows up to 64 KiB over UDP). */
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_TCP_CONNECTIONS = 100;
const TCP_IDLE_MS = 10 * 60 * 1000;

function portError(proto: 'UDP' | 'TCP', port: number, err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EACCES') return `Port ${proto} ${port} refusé : les ports < 1024 demandent des droits administrateur. Utilisez par exemple 5514.`;
  if (code === 'EADDRINUSE') return `Port ${proto} ${port} déjà utilisé par un autre programme (un autre serveur syslog ?).`;
  if (code === 'EADDRNOTAVAIL') return `Adresse d’écoute indisponible sur cette machine.`;
  return `Écoute ${proto} ${port} impossible : ${err.message}`;
}

export class SyslogReceiver {
  readonly config: SyslogConfig;
  private readonly handlers: SyslogReceiverHandlers;
  private udp: dgram.Socket | null = null;
  private tcp: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private udpState: SyslogTransportStatus;
  private tcpState: SyslogTransportStatus;
  running = false;
  startedAt: string | null = null;
  received = 0;
  refused = 0;
  lastRefusedAddress: string | null = null;

  constructor(config: SyslogConfig, handlers: SyslogReceiverHandlers) {
    this.config = config;
    this.handlers = handlers;
    this.udpState = { enabled: config.udp.enabled, listening: false, port: config.udp.port, last_error: null };
    this.tcpState = { enabled: config.tcp.enabled, listening: false, port: config.tcp.port, last_error: null };
  }

  /** Resolves once every enabled transport is listening or has failed. */
  start(): Promise<void> {
    if (this.running) return Promise.resolve();
    this.running = true;
    this.startedAt = new Date().toISOString();
    const waits: Promise<void>[] = [];
    if (this.config.udp.enabled) waits.push(this.startUdp());
    if (this.config.tcp.enabled) waits.push(this.startTcp());
    return Promise.all(waits).then(() => undefined);
  }

  stop(): void {
    this.running = false;
    this.udp?.close();
    this.udp = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.tcp?.close();
    this.tcp = null;
    this.udpState.listening = false;
    this.tcpState.listening = false;
  }

  status(): { udp: SyslogTransportStatus; tcp: SyslogTransportStatus & { connections: number } } {
    return { udp: { ...this.udpState }, tcp: { ...this.tcpState, connections: this.sockets.size } };
  }

  /** The configured source of an address, counting it as refused when it is not listed. */
  private allowed(address: string): { node_id?: string } | null {
    const src = matchSource(this.config.sources, address);
    if (!src) {
      this.refused++;
      this.lastRefusedAddress = normalizeAddress(address);
    }
    return src;
  }

  private deliver(raw: Buffer, address: string, source: { node_id?: string }, transport: 'udp' | 'tcp'): void {
    const text = raw.toString('utf8').trim();
    if (!text) return;
    this.received++;
    const parsed = parseSyslogMessage(text);
    const addr = normalizeAddress(address);
    const host = parsed.host && /^[\w.:@-]{1,128}$/.test(parsed.host) ? parsed.host : null;
    try {
      this.handlers.onMessage({ ...parsed, source_address: addr, node_id: source.node_id ?? host ?? addr, transport });
    } catch (err) {
      console.error('[syslog] message non traité :', err);
    }
  }

  private startUdp(): Promise<void> {
    return new Promise((resolve) => {
      const sock = dgram.createSocket(net.isIPv6(this.config.address) ? 'udp6' : 'udp4');
      this.udp = sock;
      let settled = false;
      sock.on('message', (msg, rinfo) => {
        const src = this.allowed(rinfo.address);
        if (src && msg.length <= MAX_MESSAGE_BYTES) this.deliver(msg, rinfo.address, src, 'udp');
      });
      sock.on('listening', () => {
        this.udpState.listening = true;
        this.udpState.port = sock.address().port;
        this.udpState.last_error = null;
        if (!settled) (settled = true), resolve();
      });
      sock.on('error', (err) => {
        this.udpState.listening = false;
        this.udpState.last_error = portError('UDP', this.config.udp.port, err);
        sock.close();
        if (this.udp === sock) this.udp = null;
        if (!settled) (settled = true), resolve();
      });
      sock.bind(this.config.udp.port, this.config.address);
    });
  }

  private startTcp(): Promise<void> {
    return new Promise((resolve) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      server.maxConnections = MAX_TCP_CONNECTIONS;
      this.tcp = server;
      let settled = false;
      server.on('listening', () => {
        const a = server.address();
        this.tcpState.listening = true;
        if (a && typeof a === 'object') this.tcpState.port = a.port;
        this.tcpState.last_error = null;
        if (!settled) (settled = true), resolve();
      });
      server.on('error', (err) => {
        this.tcpState.listening = false;
        this.tcpState.last_error = portError('TCP', this.config.tcp.port, err);
        server.close();
        if (this.tcp === server) this.tcp = null;
        if (!settled) (settled = true), resolve();
      });
      server.listen(this.config.tcp.port, this.config.address);
    });
  }

  private onConnection(socket: net.Socket): void {
    const address = socket.remoteAddress ?? '';
    const src = this.allowed(address);
    if (!src) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.setTimeout(TCP_IDLE_MS, () => socket.destroy());
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      // RFC 6587: "LEN SP MSG" (octet counting), else one message per LF (or NUL)
      for (;;) {
        const head = buf.subarray(0, 8).toString('latin1').match(/^(\d{1,6}) /);
        if (head) {
          const len = Number(head[1]);
          if (len > MAX_MESSAGE_BYTES) return socket.destroy();
          const start = head[0].length;
          if (buf.length < start + len) break;
          this.deliver(buf.subarray(start, start + len), address, src, 'tcp');
          buf = buf.subarray(start + len);
          continue;
        }
        const lf = buf.indexOf(0x0a);
        const nul = buf.indexOf(0x00);
        const end = lf < 0 ? nul : nul < 0 ? lf : Math.min(lf, nul);
        if (end < 0) break;
        this.deliver(buf.subarray(0, end), address, src, 'tcp');
        buf = buf.subarray(end + 1);
      }
      if (buf.length > MAX_MESSAGE_BYTES) socket.destroy();
    });
  }
}
