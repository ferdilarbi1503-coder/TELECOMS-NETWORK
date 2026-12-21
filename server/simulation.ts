import type { ConnectivityImpact, NodeState } from '../shared/types.js';
import { CONFIG } from './config.js';
import type { TopologyGraph } from './generator.js';
import { SeededRandom, clip } from './rng.js';

export interface SimulationStep {
  step: number;
  time_minutes: number;
  nodes: Record<string, NodeState>;
  newly_failed: string[];
  newly_congested: string[];
  recovered: string[];
  total_traffic_mbps: number;
  congestion_ratio: number;
  failure_ratio: number;
}

export interface SimulationSummary {
  initial_failures?: number;
  total_cascade_failures?: number;
  total_affected_nodes?: number;
  peak_failure_ratio?: number;
  peak_congestion_ratio?: number;
  max_congestion_ratio?: number;
  avg_total_traffic_mbps?: number;
  peak_total_traffic_mbps?: number;
  estimated_latency_increase_pct?: number;
  steps_simulated: number;
}

export interface SimulationResult {
  scenario_name: string;
  horizon_minutes: number;
  steps: SimulationStep[];
  initial_failed_nodes: string[];
  summary: SimulationSummary;
  peak_failure_ratio: number;
  final_state: SimulationStep;
}

export class TrafficEvolutionSimulator {
  private capacities: Record<string, number> = {};

  constructor(private topology: TopologyGraph) {
    for (const [id, node] of topology.nodes.entries()) {
      this.capacities[id] = node.capacity_mbps || CONFIG.network.max_capacity_mbps;
    }
  }

  run(
    initialTraffic: Record<string, number>,
    predictedTraffic: Record<string, number[]>,
    scenarioName = 'baseline',
    noiseStd = 5.0
  ): SimulationResult {
    const minPredLen = Math.min(...Object.values(predictedTraffic).map((v) => v.length));
    const horizon = Math.min(CONFIG.simulation.scenario_horizon_minutes, minPredLen);
    const rng = new SeededRandom(CONFIG.seed);

    let currentTraffic = { ...initialTraffic };
    const steps: SimulationStep[] = [];

    for (let t = 0; t < horizon; t++) {
      let newTraffic: Record<string, number> = {};
      for (const nid of this.topology.nodes.keys()) {
        const series = predictedTraffic[nid] ?? [currentTraffic[nid] ?? 0];
        const predT = t < series.length ? series[t] : series[series.length - 1];
        newTraffic[nid] = clip(predT + rng.normal(0, noiseStd), 0);
      }

      newTraffic = this.redistributeLoad(newTraffic);

      const nodeStates = this.buildNodeStates(newTraffic);
      const prevCongested = new Set<string>();
      if (steps.length > 0) {
        for (const [nid, ns] of Object.entries(steps[steps.length - 1].nodes)) {
          if (ns.is_congested) prevCongested.add(nid);
        }
      }

      const nowCongested: string[] = [];
      let totalTraffic = 0;
      for (const [nid, ns] of Object.entries(nodeStates)) {
        totalTraffic += ns.traffic_mbps;
        if (ns.is_congested) nowCongested.push(nid);
      }

      const newlyCongested = nowCongested.filter((nid) => !prevCongested.has(nid));
      const n = Object.keys(nodeStates).length;

      steps.push({
        step: t,
        time_minutes: t,
        nodes: nodeStates,
        newly_failed: [],
        newly_congested: newlyCongested,
        recovered: [],
        total_traffic_mbps: Number(totalTraffic.toFixed(2)),
        congestion_ratio: Number((nowCongested.length / Math.max(n, 1)).toFixed(4)),
        failure_ratio: 0,
      });

      currentTraffic = newTraffic;
    }

    const maxCongested = Math.max(...steps.map((s) => s.congestion_ratio), 0);
    const avgTraffic =
      steps.reduce((acc, s) => acc + s.total_traffic_mbps, 0) / Math.max(steps.length, 1);
    const peakTraffic = Math.max(...steps.map((s) => s.total_traffic_mbps), 0);

    return {
      scenario_name: scenarioName,
      horizon_minutes: horizon,
      steps,
      initial_failed_nodes: [],
      peak_failure_ratio: 0,
      final_state: steps[steps.length - 1],
      summary: {
        max_congestion_ratio: Number(maxCongested.toFixed(4)),
        avg_total_traffic_mbps: Number(avgTraffic.toFixed(2)),
        peak_total_traffic_mbps: Number(peakTraffic.toFixed(2)),
        steps_simulated: steps.length,
      },
    };
  }

  private redistributeLoad(traffic: Record<string, number>): Record<string, number> {
    const out = { ...traffic };
    const factor = CONFIG.simulation.load_redistribution_factor;
    const overload = CONFIG.traffic.overload_threshold;

    for (const nid of this.topology.nodes.keys()) {
      const cap = this.capacities[nid];
      const load = out[nid] ?? 0;
      if (load > cap * overload) {
        const overflow = (load - cap * overload) * factor;
        const neighbors = [...(this.topology.adjacency.get(nid) ?? [])];
        if (neighbors.length === 0) continue;

        neighbors.sort(
          (a, b) =>
            this.capacities[b] - (out[b] ?? 0) - (this.capacities[a] - (out[a] ?? 0))
        );
        const perNb = overflow / neighbors.length;
        out[nid] -= overflow;
        for (const nb of neighbors) {
          out[nb] = (out[nb] ?? 0) + perNb;
        }
      }
    }

    return out;
  }

  private buildNodeStates(traffic: Record<string, number>): Record<string, NodeState> {
    const states: Record<string, NodeState> = {};
    for (const nid of this.topology.nodes.keys()) {
      const cap = this.capacities[nid];
      const traf = Math.max(0, traffic[nid] ?? 0);
      const util = cap > 0 ? traf / cap : 0;
      states[nid] = {
        node_id: nid,
        traffic_mbps: Number(traf.toFixed(2)),
        capacity_mbps: cap,
        utilization: Number(util.toFixed(4)),
        is_congested: util > CONFIG.traffic.congestion_threshold,
        is_overloaded: util > CONFIG.traffic.overload_threshold,
        is_failed: false,
        failure_risk: 0,
        congestion_risk: 0,
      };
    }
    return states;
  }
}

export class FailurePropagationSimulator {
  private capacities: Record<string, number> = {};
  private rng: SeededRandom;

  constructor(private topology: TopologyGraph, seed = CONFIG.seed) {
    this.rng = new SeededRandom(seed);
    for (const [id, node] of topology.nodes.entries()) {
      this.capacities[id] = node.capacity_mbps || CONFIG.network.max_capacity_mbps;
    }
  }

  run(
    initialTraffic: Record<string, number>,
    failedNodes: string[],
    failureRiskScores: Record<string, number> = {},
    scenarioName = 'failure_scenario'
  ): SimulationResult {
    const depth = CONFIG.failure.propagation_depth;
    const cascadeFactor = CONFIG.failure.cascade_factor;

    let currentTraffic = { ...initialTraffic };
    const failedSet = new Set<string>(failedNodes);
    const steps: SimulationStep[] = [];

    const step0 = this.applyFailures(0, currentTraffic, failedSet, [...failedNodes], failureRiskScores);
    steps.push(step0);
    currentTraffic = Object.fromEntries(
      Object.entries(step0.nodes).map(([nid, ns]) => [nid, ns.traffic_mbps])
    );

    for (let d = 1; d <= depth; d++) {
      const newFailures: string[] = [];
      const newTraffic = { ...currentTraffic };

      for (const nid of Array.from(failedSet)) {
        if (!this.topology.nodes.has(nid)) continue;
        const loadToShed = currentTraffic[nid] ?? 0;
        const neighbors = (this.topology.adjacency.get(nid) ?? []).filter(
          (n) => !failedSet.has(n)
        );
        if (neighbors.length === 0) continue;
        const perNb = loadToShed / neighbors.length;
        for (const nb of neighbors) {
          newTraffic[nb] = (newTraffic[nb] ?? 0) + perNb;
        }
      }

      for (const [nid, load] of Object.entries(newTraffic)) {
        if (failedSet.has(nid)) continue;
        const cap = this.capacities[nid] ?? CONFIG.network.max_capacity_mbps;
        const util = cap > 0 ? load / cap : 0;
        if (util > CONFIG.traffic.overload_threshold) {
          let pCascade = cascadeFactor;
          if (nid in failureRiskScores) {
            pCascade = Math.min(1.0, pCascade + failureRiskScores[nid] * 0.3);
          }
          if (this.rng.random() < pCascade) {
            newFailures.push(nid);
          }
        }
      }

      for (const nid of newFailures) failedSet.add(nid);
      for (const nid of failedSet) newTraffic[nid] = 0;

      const step = this.applyFailures(d, newTraffic, failedSet, newFailures, failureRiskScores);
      steps.push(step);
      currentTraffic = newTraffic;

      if (newFailures.length === 0) break;
    }

    const allFailed = new Set<string>();
    for (const s of steps) for (const f of s.newly_failed) allFailed.add(f);

    const peakFailureRatio = Math.max(...steps.map((s) => s.failure_ratio), 0);
    const peakCongestionRatio = Math.max(...steps.map((s) => s.congestion_ratio), 0);
    const latencyInc = Number((steps[steps.length - 1].congestion_ratio * 100).toFixed(1));

    return {
      scenario_name: scenarioName,
      horizon_minutes: steps.length,
      steps,
      initial_failed_nodes: [...failedNodes],
      peak_failure_ratio: peakFailureRatio,
      final_state: steps[steps.length - 1],
      summary: {
        initial_failures: failedNodes.length,
        total_cascade_failures: allFailed.size - failedNodes.length,
        total_affected_nodes: allFailed.size,
        peak_failure_ratio: Number(peakFailureRatio.toFixed(4)),
        peak_congestion_ratio: Number(peakCongestionRatio.toFixed(4)),
        estimated_latency_increase_pct: latencyInc,
        steps_simulated: steps.length,
      },
    };
  }

  private applyFailures(
    stepNum: number,
    traffic: Record<string, number>,
    failedSet: Set<string>,
    newlyFailed: string[],
    riskScores: Record<string, number>
  ): SimulationStep {
    const nodeStates: Record<string, NodeState> = {};
    let nFailed = 0;
    let nCong = 0;
    let totalTraffic = 0;

    for (const nid of this.topology.nodes.keys()) {
      const cap = this.capacities[nid] ?? CONFIG.network.max_capacity_mbps;
      const isFailed = failedSet.has(nid);
      const traf = isFailed ? 0 : traffic[nid] ?? 0;
      const util = cap > 0 ? traf / cap : 0;
      const isCong = util > CONFIG.traffic.congestion_threshold;
      const isOver = util > CONFIG.traffic.overload_threshold;

      if (isFailed) nFailed++;
      if (isCong) nCong++;
      totalTraffic += traf;

      nodeStates[nid] = {
        node_id: nid,
        traffic_mbps: Number(traf.toFixed(2)),
        capacity_mbps: cap,
        utilization: Number(util.toFixed(4)),
        is_congested: isCong,
        is_overloaded: isOver,
        is_failed: isFailed,
        failure_risk: riskScores[nid] ?? 0,
        congestion_risk: 0,
      };
    }

    const n = Object.keys(nodeStates).length;
    return {
      step: stepNum,
      time_minutes: stepNum * 5,
      nodes: nodeStates,
      newly_failed: newlyFailed,
      newly_congested: [],
      recovered: [],
      total_traffic_mbps: Number(totalTraffic.toFixed(2)),
      failure_ratio: Number((nFailed / Math.max(n, 1)).toFixed(4)),
      congestion_ratio: Number((nCong / Math.max(n, 1)).toFixed(4)),
    };
  }

  analyzeConnectivity(failedNodes: string[]): ConnectivityImpact {
    const removed = new Set(failedNodes);
    const activeNodes = Array.from(this.topology.nodes.keys()).filter((n) => !removed.has(n));
    const visited = new Set<string>();
    const componentSizes: number[] = [];

    for (const start of activeNodes) {
      if (visited.has(start)) continue;
      const queue = [start];
      visited.add(start);
      let size = 0;

      while (queue.length > 0) {
        const curr = queue.shift()!;
        size++;
        for (const nb of this.topology.adjacency.get(curr) ?? []) {
          if (!removed.has(nb) && !visited.has(nb)) {
            visited.add(nb);
            queue.push(nb);
          }
        }
      }
      componentSizes.push(size);
    }

    const largest = componentSizes.length > 0 ? Math.max(...componentSizes) : 0;
    const isolated = componentSizes.filter((s) => s === 1).length;

    return {
      is_connected: activeNodes.length > 0 && componentSizes.length === 1,
      num_components: componentSizes.length,
      largest_component_size: largest,
      isolated_nodes: isolated,
    };
  }
}
