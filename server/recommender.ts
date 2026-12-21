import type { NodeState, Priority, Recommendation, RiskSummary } from '../shared/types.js';
import type { SimulationResult } from './simulation.js';

const PRIORITY_RANK: Record<Priority, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export interface DecisionReport {
  timestamp_minutes: number;
  num_nodes: number;
  risk_summary: RiskSummary;
  recommendations: Recommendation[];
  critical_actions: Recommendation[];
  sorted_recommendations: Recommendation[];
}

export class DecisionRecommender {
  analyze(
    nodeStates: Record<string, NodeState>,
    failureRisks: Record<string, number> = {},
    sim?: SimulationResult | null
  ): DecisionReport {
    const raw: Recommendation[] = [
      ...this.ruleCriticalOverload(nodeStates),
      ...this.ruleImminentFailure(nodeStates, failureRisks),
      ...this.ruleCascadeRisk(sim),
      ...this.ruleBandwidthAllocation(nodeStates),
      ...this.ruleTrafficRerouting(nodeStates),
      ...this.ruleMaintenanceTrigger(nodeStates, failureRisks),
      ...this.ruleProactiveScale(nodeStates, sim),
    ];

    const seen = new Set<string>();
    const unique: Recommendation[] = [];
    for (const rec of raw) {
      const key = `${rec.action_type}|${[...rec.target_nodes].sort().join(',')}`;
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(rec);
      }
    }

    const sorted = [...unique].sort(
      (a, b) => (PRIORITY_RANK[a.priority] ?? 99) - (PRIORITY_RANK[b.priority] ?? 99)
    );
    const criticalActions = unique.filter((r) => r.priority === 'critical');

    return {
      timestamp_minutes: 0,
      num_nodes: Object.keys(nodeStates).length,
      risk_summary: this.computeRiskSummary(nodeStates, failureRisks),
      recommendations: unique,
      critical_actions: criticalActions,
      sorted_recommendations: sorted,
    };
  }

  private ruleCriticalOverload(states: Record<string, NodeState>): Recommendation[] {
    const recs: Recommendation[] = [];
    for (const [nid, ns] of Object.entries(states)) {
      if (ns.is_overloaded && !ns.is_failed) {
        recs.push({
          action_type: 'alert',
          priority: 'critical',
          target_nodes: [nid],
          description: `Node ${nid} is OVERLOADED at ${(ns.utilization * 100).toFixed(1)}% utilization (${ns.traffic_mbps.toFixed(0)}/${ns.capacity_mbps.toFixed(0)} Mbps). Immediate action required.`,
          benefit_estimate: 'Prevent imminent failure',
          execution_command: `ALERT: Dispatch on-call team for ${nid}`,
        });
      }
    }
    return recs;
  }

  private ruleImminentFailure(
    states: Record<string, NodeState>,
    risks: Record<string, number>
  ): Recommendation[] {
    const recs: Recommendation[] = [];
    for (const [nid, risk] of Object.entries(risks)) {
      const ns = states[nid];
      if (risk > 0.7 && ns && !ns.is_failed) {
        recs.push({
          action_type: 'maintenance',
          priority: risk > 0.9 ? 'critical' : 'high',
          target_nodes: [nid],
          description: `Node ${nid} has ${(risk * 100).toFixed(0)}% failure probability predicted by GNN model. Current utilization: ${(ns.utilization * 100).toFixed(1)}%.`,
          benefit_estimate: `Prevent failure with ${(risk * 100).toFixed(0)}% probability`,
          execution_command: `MAINTENANCE: Schedule immediate inspection of ${nid}. Check hardware health, cooling, and power supply.`,
        });
      }
    }
    return recs;
  }

  private ruleCascadeRisk(sim?: SimulationResult | null): Recommendation[] {
    const cascadeCount = sim?.summary.total_cascade_failures ?? 0;
    if (!sim || cascadeCount < 2) return [];

    const affected: string[] = [];
    for (const step of sim.steps) affected.push(...step.newly_failed);

    return [
      {
        action_type: 'alert',
        priority: 'critical',
        target_nodes: Array.from(new Set(affected.slice(0, 5))),
        description: `Simulation shows: ${cascadeCount} cascade failures expected. Peak failure ratio: ${(sim.peak_failure_ratio * 100).toFixed(1)}%. Estimated latency increase: ${(sim.summary.estimated_latency_increase_pct ?? 0).toFixed(0)}%.`,
        benefit_estimate: 'Prevent cascade collapse',
        execution_command: 'EMERGENCY: Activate failover plan. Pre-position spare capacity.',
      },
    ];
  }

  private ruleBandwidthAllocation(states: Record<string, NodeState>): Recommendation[] {
    const recs: Recommendation[] = [];
    for (const [nid, ns] of Object.entries(states)) {
      if (ns.is_congested && !ns.is_overloaded) {
        const needed = ns.traffic_mbps * 0.2;
        recs.push({
          action_type: 'allocate_bandwidth',
          priority: 'high',
          target_nodes: [nid],
          description: `Node ${nid} at ${(ns.utilization * 100).toFixed(1)}% utilization. Pre-allocate additional ${needed.toFixed(0)} Mbps bandwidth.`,
          benefit_estimate: 'Prevent congestion escalation',
          execution_command: `BANDWIDTH: Reserve ${needed.toFixed(0)} Mbps on ${nid}. Activate QoS priority queuing.`,
        });
      }
    }
    return recs;
  }

  private ruleTrafficRerouting(states: Record<string, NodeState>): Recommendation[] {
    const recs: Recommendation[] = [];
    const overloaded = Object.entries(states)
      .filter(([, ns]) => ns.is_overloaded)
      .map(([nid]) => nid);
    const healthy = Object.entries(states)
      .filter(([, ns]) => ns.utilization < 0.5 && !ns.is_failed)
      .map(([nid]) => nid);

    for (const src of overloaded) {
      if (healthy.length === 0) continue;
      const targets = healthy.slice(0, Math.min(3, healthy.length));
      const amount = states[src].traffic_mbps * 0.3;
      recs.push({
        action_type: 'reroute_traffic',
        priority: 'high',
        target_nodes: [src, ...targets],
        description: `Reroute ${amount.toFixed(0)} Mbps from overloaded ${src} to healthy nodes: ${targets.join(', ')}.`,
        benefit_estimate: 'Reduce overload by ~30%',
        execution_command: `REROUTE: Update routing tables. Transfer load from ${src} -> ${targets.join(', ')}.`,
      });
    }
    return recs;
  }

  private ruleMaintenanceTrigger(
    states: Record<string, NodeState>,
    risks: Record<string, number>
  ): Recommendation[] {
    const recs: Recommendation[] = [];
    for (const [nid, risk] of Object.entries(risks)) {
      if (risk > 0.4 && risk <= 0.7 && nid in states) {
        recs.push({
          action_type: 'maintenance',
          priority: 'medium',
          target_nodes: [nid],
          description: `Node ${nid} has ${(risk * 100).toFixed(0)}% failure risk. Schedule predictive maintenance during next low-traffic window (02:00-06:00).`,
          benefit_estimate: 'Reduce failure probability by ~60%',
          execution_command: `MAINTENANCE: Schedule ${nid} for 02:00 maintenance window. Assign field engineer.`,
        });
      }
    }
    return recs;
  }

  private ruleProactiveScale(
    states: Record<string, NodeState>,
    sim?: SimulationResult | null
  ): Recommendation[] {
    if (!sim) return [];
    const recs: Recommendation[] = [];
    for (const [nid, ns] of Object.entries(sim.final_state.nodes)) {
      if (ns.is_congested && !states[nid]?.is_congested) {
        recs.push({
          action_type: 'scale_up',
          priority: 'medium',
          target_nodes: [nid],
          description: `Simulation predicts ${nid} will become congested in ~${sim.horizon_minutes} minutes. Proactively scale capacity.`,
          benefit_estimate: 'Prevent future congestion',
          execution_command: `SCALE: Activate virtual capacity expansion on ${nid}. Enable carrier aggregation.`,
        });
      }
    }
    return recs;
  }

  private computeRiskSummary(
    states: Record<string, NodeState>,
    risks: Record<string, number>
  ): RiskSummary {
    const vals = Object.values(states);
    const nTotal = vals.length;
    const nFailed = vals.filter((ns) => ns.is_failed).length;
    const nOverloaded = vals.filter((ns) => ns.is_overloaded).length;
    const nCongested = vals.filter((ns) => ns.is_congested).length;
    const avgUtil =
      vals.reduce((acc, ns) => acc + ns.utilization, 0) / Math.max(nTotal, 1);
    const highRiskCount = Object.values(risks).filter((r) => r > 0.7).length;
    const health = Math.max(
      0,
      1.0 - (nFailed + nOverloaded * 0.5 + nCongested * 0.2) / Math.max(nTotal, 1)
    );

    return {
      total_nodes: nTotal,
      failed_nodes: nFailed,
      overloaded_nodes: nOverloaded,
      congested_nodes: nCongested,
      avg_utilization: Number(avgUtil.toFixed(4)),
      high_risk_nodes: highRiskCount,
      network_health_score: Number(health.toFixed(3)),
    };
  }
}
