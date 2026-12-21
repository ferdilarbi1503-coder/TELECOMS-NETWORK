import type { NodeType, TopologyEdge, TopologyNode } from '../shared/types.js';
import { CONFIG } from './config.js';
import { SeededRandom, clip } from './rng.js';

export interface TrafficRecord {
  timestamp: string;
  node_id: string;
  node_type: NodeType;
  traffic_mbps: number;
  num_users: number;
  latency_ms: number;
  packet_loss_pct: number;
  sinr_db: number;
  cpu_usage: number;
  temperature_c: number;
  hour_sin: number;
  hour_cos: number;
  utilization: number;
  is_congested: number;
  is_overloaded: number;
}

export interface TopologyGraph {
  nodes: Map<string, TopologyNode>;
  edges: TopologyEdge[];
  adjacency: Map<string, string[]>;
}

export interface GraphFeatures {
  nodeFeatures: number[][];
  edgeIndex: [number[], number[]];
  edgeAttr: number[][];
  nodeOrder: string[];
}

export class SyntheticDataGenerator {
  private rng: SeededRandom;
  public numNodes: number;
  public timeSteps: number;
  public nodeIds: string[];

  constructor(seed = CONFIG.seed) {
    this.rng = new SeededRandom(seed);
    this.numNodes = CONFIG.network.num_nodes;
    this.timeSteps = CONFIG.traffic.time_steps;
    this.nodeIds = Array.from({ length: this.numNodes }, (_, i) =>
      `NODE_${String(i).padStart(3, '0')}`
    );
  }

  private diurnalPattern(hour: number): number {
    const morning = Math.exp(-0.5 * ((hour - CONFIG.traffic.peak_hour_morning) / 2) ** 2);
    const evening = Math.exp(-0.5 * ((hour - CONFIG.traffic.peak_hour_evening) / 2) ** 2);
    const nightValley = 0.2;
    return nightValley + (1 - nightValley) * Math.max(morning, evening);
  }

  private nodeType(idx: number): NodeType {
    const types = CONFIG.network.node_types;
    return types[idx % types.length];
  }

  generateTrafficData(startTimeIso = '2024-01-01T00:00:00Z'): TrafficRecord[] {
    const startMs = Date.parse(startTimeIso);
    const records: TrafficRecord[] = [];
    const maxCap = CONFIG.network.max_capacity_mbps;

    for (let nIdx = 0; nIdx < this.nodeIds.length; nIdx++) {
      const nodeId = this.nodeIds[nIdx];
      const baseLoad = this.rng.uniform(0.2, 0.8) * CONFIG.traffic.base_traffic_mean;

      for (let t = 0; t < this.timeSteps; t++) {
        const ts = new Date(startMs + t * 60_000);
        const hour = ts.getUTCHours() + ts.getUTCMinutes() / 60;
        const diurnal = this.diurnalPattern(hour);
        const dayOfWeek = ts.getUTCDay();
        const weekly = dayOfWeek === 0 || dayOfWeek === 6 ? 0.7 : 1.0;
        const spike = this.rng.random() < 0.02 ? this.rng.exponential(0.1) : 0.0;

        let trafficMbps =
          baseLoad * diurnal * weekly +
          spike * CONFIG.traffic.base_traffic_mean +
          this.rng.normal(0, CONFIG.traffic.base_traffic_std * 0.15);
        trafficMbps = clip(trafficMbps, 0, maxCap);

        const utilization = trafficMbps / maxCap;
        const numUsers = Math.floor(trafficMbps * this.rng.uniform(0.8, 1.2) * 0.5);
        const latencyMs = 5 + utilization * 80 + this.rng.exponential(2);
        const packetLossPct = clip(utilization ** 3 * 5 + this.rng.exponential(0.1), 0, 10);
        const sinrDb = 20 - utilization * 10 + this.rng.normal(0, 1.5);
        const cpuUsage = clip(utilization * 0.9 + this.rng.uniform(0, 0.1), 0, 1);
        const tempC = 40 + cpuUsage * 30 + this.rng.normal(0, 2);

        const hourSin = Math.sin((2 * Math.PI * hour) / 24);
        const hourCos = Math.cos((2 * Math.PI * hour) / 24);

        records.push({
          timestamp: ts.toISOString(),
          node_id: nodeId,
          node_type: this.nodeType(nIdx),
          traffic_mbps: Number(trafficMbps.toFixed(2)),
          num_users: numUsers,
          latency_ms: Number(latencyMs.toFixed(2)),
          packet_loss_pct: Number(packetLossPct.toFixed(4)),
          sinr_db: Number(sinrDb.toFixed(2)),
          cpu_usage: Number(cpuUsage.toFixed(4)),
          temperature_c: Number(tempC.toFixed(2)),
          hour_sin: Number(hourSin.toFixed(6)),
          hour_cos: Number(hourCos.toFixed(6)),
          utilization: Number(utilization.toFixed(4)),
          is_congested: utilization > CONFIG.traffic.congestion_threshold ? 1 : 0,
          is_overloaded: utilization > CONFIG.traffic.overload_threshold ? 1 : 0,
        });
      }
    }

    return records;
  }

  generateTopology(): TopologyGraph {
    const nodes = new Map<string, TopologyNode>();
    const edges: TopologyEdge[] = [];
    const adjacency = new Map<string, string[]>();
    const edgeSet = new Set<string>();

    for (let i = 0; i < this.numNodes; i++) {
      const nodeId = this.nodeIds[i];
      nodes.set(nodeId, {
        node_id: nodeId,
        node_type: this.nodeType(i),
        capacity_mbps: Number(
          this.rng.uniform(CONFIG.network.min_capacity_mbps, CONFIG.network.max_capacity_mbps).toFixed(2)
        ),
        latitude: Number(this.rng.uniform(48.8, 48.9).toFixed(6)),
        longitude: Number(this.rng.uniform(2.3, 2.4).toFixed(6)),
        region: `REGION_${i % 4}`,
      });
      adjacency.set(nodeId, []);
    }

    const addEdge = (u: string, v: string) => {
      if (u === v) return;
      const key = u < v ? `${u}|${v}` : `${v}|${u}`;
      if (edgeSet.has(key)) return;
      edgeSet.add(key);
      edges.push({
        source: u,
        target: v,
        bandwidth_mbps: Number(this.rng.uniform(100, 1000).toFixed(2)),
        latency_ms: Number(this.rng.uniform(1, 20).toFixed(2)),
        reliability: Number(this.rng.uniform(0.95, 0.9999).toFixed(5)),
      });
      adjacency.get(u)!.push(v);
      adjacency.get(v)!.push(u);
    };

    // Ring for guaranteed connectivity
    for (let i = 0; i < this.numNodes; i++) {
      addEdge(this.nodeIds[i], this.nodeIds[(i + 1) % this.numNodes]);
    }

    // Small-world random extra edges
    const targetEdges = Math.floor(this.numNodes * CONFIG.network.num_edges_factor);
    let attempts = 0;
    while (edges.length < targetEdges && attempts < 10_000) {
      const u = this.rng.choice(this.nodeIds);
      const v = this.rng.choice(this.nodeIds);
      addEdge(u, v);
      attempts++;
    }

    return { nodes, edges, adjacency };
  }
}

export function prepareGraphFeatures(
  trafficRecords: TrafficRecord[],
  topology: TopologyGraph
): GraphFeatures {
  const nodeOrder = Array.from(topology.nodes.keys());
  const nodeToIdx = new Map<string, number>();
  nodeOrder.forEach((n, i) => nodeToIdx.set(n, i));

  // Mean features per node across traffic records (matching DataPreprocessor.prepare_graph_features)
  const sums = new Map<string, number[]>();
  const counts = new Map<string, number>();

  for (const r of trafficRecords) {
    let acc = sums.get(r.node_id);
    if (!acc) {
      acc = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      sums.set(r.node_id, acc);
      counts.set(r.node_id, 0);
    }
    acc[0] += r.traffic_mbps;
    acc[1] += r.num_users;
    acc[2] += r.latency_ms;
    acc[3] += r.packet_loss_pct;
    acc[4] += r.sinr_db;
    acc[5] += r.cpu_usage;
    acc[6] += r.temperature_c;
    acc[7] += r.hour_sin;
    acc[8] += r.hour_cos;
    counts.set(r.node_id, counts.get(r.node_id)! + 1);
  }

  const nodeFeatures = nodeOrder.map((nid) => {
    const acc = sums.get(nid);
    const cnt = counts.get(nid) ?? 0;
    if (!acc || cnt === 0) return [0, 0, 0, 0, 0, 0, 0, 0, 0];
    return acc.map((v) => v / cnt);
  });

  const src: number[] = [];
  const dst: number[] = [];
  const edgeAttr: number[][] = [];

  for (const e of topology.edges) {
    const u = nodeToIdx.get(e.source);
    const v = nodeToIdx.get(e.target);
    if (u === undefined || v === undefined) continue;
    src.push(u);
    dst.push(v);
    edgeAttr.push([e.bandwidth_mbps / 1000, e.latency_ms / 100, e.reliability]);
  }

  // Bidirectional edges
  const biSrc = [...src, ...dst];
  const biDst = [...dst, ...src];
  const biAttr = [...edgeAttr, ...edgeAttr];

  return {
    nodeFeatures,
    edgeIndex: [biSrc, biDst],
    edgeAttr: biAttr,
    nodeOrder,
  };
}
