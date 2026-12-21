import { SeededRandom, clip } from './rng.js';

const GELU_C = Math.sqrt(2 / Math.PI);

function sigmoid(x: number): number {
  const c = clip(x, -30, 30);
  return 1 / (1 + Math.exp(-c));
}

function gelu(x: number): number {
  return 0.5 * x * (1 + Math.tanh(GELU_C * (x + 0.044715 * x ** 3)));
}

function geluGrad(x: number): number {
  const t = Math.tanh(GELU_C * (x + 0.044715 * x ** 3));
  return 0.5 * (1 + t) + 0.5 * x * (1 - t * t) * GELU_C * (1 + 3 * 0.044715 * x * x);
}

/** Masked mean binary cross-entropy; null when no node carries a label. */
function maskedBce(probs: number[], targets: number[], mask: boolean[], eps = 1e-7): number | null {
  let sum = 0;
  let n = 0;
  for (let i = 0; i < probs.length; i++) {
    if (!mask[i]) continue;
    const p = clip(probs[i], eps, 1 - eps);
    sum += -(targets[i] * Math.log(p) + (1 - targets[i]) * Math.log(1 - p));
    n++;
  }
  return n > 0 ? sum / n : null;
}

export type EdgeIndex = [number[], number[]];

export interface GnnFitOptions {
  epochs?: number;
  learningRate?: number;
  weightDecay?: number;
  /** Per-node flags: false = label unknown (not measured), excluded from the loss. */
  failureMask?: boolean[];
  congestionMask?: boolean[];
}

export interface GnnFitResult {
  /** Total masked BCE (failure + congestion) per epoch, measured before each update. */
  lossHistory: number[];
  finalLoss: number | null;
  initialLoss: number | null;
  failureLabeled: number;
  congestionLabeled: number;
}

interface Layer {
  W: number[][]; // (2 * inDim) x outDim: [self features | mean of neighbours]
  b: number[];
}

interface ForwardCache {
  inputs: number[][][]; // H entering each layer
  combined: number[][][];
  preAct: number[][][];
  counts: number[];
  H: number[][];
  failLogits: number[];
  congLogits: number[];
}

/** Adam moment buffers shaped like a parameter. */
class AdamState {
  m: number[];
  v: number[];
  constructor(size: number) {
    this.m = Array(size).fill(0);
    this.v = Array(size).fill(0);
  }
}

/**
 * Message-passing GNN (mean aggregation, GELU) with two sigmoid heads:
 * failure risk and congestion risk.
 *
 * - Inputs are z-score standardised with statistics frozen at fit time
 *   (constant features become 0, so they carry no spurious signal).
 * - All weights are trained by full backpropagation with Adam on a masked BCE loss.
 */
export class GNNFailurePredictor {
  private rng: SeededRandom;
  private layers: Layer[] = [];
  private wFail: number[];
  private wCong: number[];
  private bFail = 0;
  private bCong = 0;
  private featMean: number[] | null = null;
  private featStd: number[] | null = null;

  constructor(
    private readonly inputSize = 9,
    hiddenSize = 32,
    numLayers = 2,
    seed = 42
  ) {
    this.rng = new SeededRandom(seed);
    let inSz = inputSize;
    for (let l = 0; l < numLayers; l++) {
      // Glorot-normal on the concatenated [self | neighbour] input
      const scale = Math.sqrt(2.0 / (2 * inSz + hiddenSize));
      const W = Array.from({ length: inSz * 2 }, () =>
        Array.from({ length: hiddenSize }, () => this.rng.normal(0, scale))
      );
      this.layers.push({ W, b: Array(hiddenSize).fill(0) });
      inSz = hiddenSize;
    }
    this.wFail = Array.from({ length: hiddenSize }, () => this.rng.normal(0, 0.1));
    this.wCong = Array.from({ length: hiddenSize }, () => this.rng.normal(0, 0.1));
  }

  private computeStats(features: number[][]): { mean: number[]; std: number[] } {
    // Non-finite values (e.g. NaN for a field that was not measured) are ignored
    const mean = Array(this.inputSize).fill(0);
    const std = Array(this.inputSize).fill(0);
    for (let f = 0; f < this.inputSize; f++) {
      const vals = features.map((row) => row[f]).filter((v) => Number.isFinite(v));
      if (vals.length === 0) continue;
      mean[f] = vals.reduce((a, b) => a + b, 0) / vals.length;
      std[f] = Math.sqrt(vals.reduce((a, b) => a + (b - mean[f]) ** 2, 0) / vals.length);
    }
    return { mean, std };
  }

  private standardize(features: number[][]): number[][] {
    const stats =
      this.featMean && this.featStd
        ? { mean: this.featMean, std: this.featStd }
        : this.computeStats(features);
    return features.map((row) =>
      Array.from({ length: this.inputSize }, (_, f) => {
        const v = Number.isFinite(row[f]) ? row[f] : stats.mean[f];
        // Constant feature: no information, neutral value
        return stats.std[f] > 1e-9 ? clip((v - stats.mean[f]) / stats.std[f], -6, 6) : 0;
      })
    );
  }

  private forwardCached(nodeFeatures: number[][], edgeIndex: EdgeIndex): ForwardCache {
    const N = nodeFeatures.length;
    const [src, dst] = edgeIndex;
    const counts: number[] = Array(N).fill(0);
    for (let e = 0; e < dst.length; e++) counts[dst[e]] += 1;

    let H = this.standardize(nodeFeatures);
    const inputs: number[][][] = [];
    const combinedAll: number[][][] = [];
    const preActAll: number[][][] = [];

    for (const { W, b } of this.layers) {
      inputs.push(H);
      const dim = H[0]?.length ?? 0;
      const agg: number[][] = Array.from({ length: N }, () => Array(dim).fill(0));
      for (let e = 0; e < src.length; e++) {
        for (let f = 0; f < dim; f++) agg[dst[e]][f] += H[src[e]][f];
      }
      const combined = H.map((h, i) => {
        const denom = Math.max(counts[i], 1);
        return [...h, ...agg[i].map((v) => v / denom)];
      });
      const preAct = combined.map((c) =>
        b.map((bj, j) => {
          let s = bj;
          for (let k = 0; k < c.length; k++) s += c[k] * W[k][j];
          return s;
        })
      );
      combinedAll.push(combined);
      preActAll.push(preAct);
      H = preAct.map((row) => row.map(gelu));
    }

    const dot = (h: number[], w: number[], bias: number) =>
      h.reduce((acc, v, j) => acc + v * w[j], bias);
    return {
      inputs,
      combined: combinedAll,
      preAct: preActAll,
      counts,
      H,
      failLogits: H.map((h) => dot(h, this.wFail, this.bFail)),
      congLogits: H.map((h) => dot(h, this.wCong, this.bCong)),
    };
  }

  /** Masked total loss on the current weights (failure + congestion heads). */
  loss(
    nodeFeatures: number[][],
    edgeIndex: EdgeIndex,
    yFailure: number[],
    yCongestion: number[],
    failureMask: boolean[] = yFailure.map(() => true),
    congestionMask: boolean[] = yCongestion.map(() => true)
  ): number | null {
    const c = this.forwardCached(nodeFeatures, edgeIndex);
    const lf = maskedBce(c.failLogits.map(sigmoid), yFailure, failureMask);
    const lc = maskedBce(c.congLogits.map(sigmoid), yCongestion, congestionMask);
    if (lf === null && lc === null) return null;
    return (lf ?? 0) + (lc ?? 0);
  }

  fit(
    nodeFeatures: number[][],
    edgeIndex: EdgeIndex,
    yFailure: number[],
    yCongestion: number[],
    options: GnnFitOptions = {}
  ): GnnFitResult {
    const N = nodeFeatures.length;
    const epochs = Math.max(1, Math.round(options.epochs ?? 200));
    const lr = options.learningRate ?? 0.01;
    const wd = options.weightDecay ?? 1e-4;
    const fMask = options.failureMask ?? yFailure.map(() => true);
    const cMask = options.congestionMask ?? yCongestion.map(() => true);
    const nF = fMask.filter(Boolean).length;
    const nC = cMask.filter(Boolean).length;

    // Freeze normalisation statistics on the training graph
    const stats = this.computeStats(nodeFeatures);
    this.featMean = stats.mean;
    this.featStd = stats.std;

    const result: GnnFitResult = {
      lossHistory: [],
      finalLoss: null,
      initialLoss: null,
      failureLabeled: nF,
      congestionLabeled: nC,
    };
    if (N === 0 || (nF === 0 && nC === 0)) return result;

    // Flat views of every parameter for Adam
    const params: { get: () => number[]; set: (v: number[]) => void }[] = [];
    for (const layer of this.layers) {
      params.push({ get: () => layer.W.flat(), set: (v) => {
        const out = layer.b.length;
        layer.W = layer.W.map((_, k) => v.slice(k * out, (k + 1) * out));
      } });
      params.push({ get: () => layer.b, set: (v) => { layer.b = v; } });
    }
    params.push({ get: () => this.wFail, set: (v) => { this.wFail = v; } });
    params.push({ get: () => [this.bFail], set: (v) => { this.bFail = v[0]; } });
    params.push({ get: () => this.wCong, set: (v) => { this.wCong = v; } });
    params.push({ get: () => [this.bCong], set: (v) => { this.bCong = v[0]; } });
    const adam = params.map((p) => new AdamState(p.get().length));
    const beta1 = 0.9;
    const beta2 = 0.999;

    for (let t = 1; t <= epochs; t++) {
      const grads = this.gradients(nodeFeatures, edgeIndex, yFailure, yCongestion, fMask, cMask);
      result.lossHistory.push(grads.loss);
      params.forEach((p, idx) => {
        const w = p.get();
        const g = grads.flat[idx];
        const st = adam[idx];
        const isBias = idx % 2 === 1; // b, bFail, bCong: no weight decay
        const next = w.map((wi, i) => {
          const gi = g[i] + (isBias ? 0 : wd * wi);
          st.m[i] = beta1 * st.m[i] + (1 - beta1) * gi;
          st.v[i] = beta2 * st.v[i] + (1 - beta2) * gi * gi;
          const mHat = st.m[i] / (1 - beta1 ** t);
          const vHat = st.v[i] / (1 - beta2 ** t);
          return wi - (lr * mHat) / (Math.sqrt(vHat) + 1e-8);
        });
        p.set(next);
      });
    }

    result.initialLoss = result.lossHistory[0] ?? null;
    result.finalLoss = this.loss(nodeFeatures, edgeIndex, yFailure, yCongestion, fMask, cMask);
    return result;
  }

  /**
   * Analytic gradients of the masked loss. Returned in the same order as the
   * parameter list built in fit(): [W1, b1, W2, b2, ..., wFail, bFail, wCong, bCong].
   */
  gradients(
    nodeFeatures: number[][],
    edgeIndex: EdgeIndex,
    yFailure: number[],
    yCongestion: number[],
    failureMask: boolean[],
    congestionMask: boolean[]
  ): { loss: number; flat: number[][] } {
    const c = this.forwardCached(nodeFeatures, edgeIndex);
    const N = nodeFeatures.length;
    const nF = failureMask.filter(Boolean).length;
    const nC = congestionMask.filter(Boolean).length;
    const pF = c.failLogits.map(sigmoid);
    const pC = c.congLogits.map(sigmoid);
    const loss =
      (maskedBce(pF, yFailure, failureMask) ?? 0) + (maskedBce(pC, yCongestion, congestionMask) ?? 0);

    // d loss / d logit for sigmoid + BCE is (p - y), averaged over labelled nodes
    const dF = pF.map((p, i) => (failureMask[i] && nF > 0 ? (p - yFailure[i]) / nF : 0));
    const dC = pC.map((p, i) => (congestionMask[i] && nC > 0 ? (p - yCongestion[i]) / nC : 0));

    const hid = this.wFail.length;
    const gWFail = Array(hid).fill(0);
    const gWCong = Array(hid).fill(0);
    let gBFail = 0;
    let gBCong = 0;
    let dH: number[][] = Array.from({ length: N }, () => Array(hid).fill(0));
    for (let i = 0; i < N; i++) {
      gBFail += dF[i];
      gBCong += dC[i];
      for (let j = 0; j < hid; j++) {
        gWFail[j] += dF[i] * c.H[i][j];
        gWCong[j] += dC[i] * c.H[i][j];
        dH[i][j] = dF[i] * this.wFail[j] + dC[i] * this.wCong[j];
      }
    }

    const [src, dst] = edgeIndex;
    const layerGrads: number[][][] = [];
    for (let l = this.layers.length - 1; l >= 0; l--) {
      const { W } = this.layers[l];
      const combined = c.combined[l];
      const preAct = c.preAct[l];
      const inDim = c.inputs[l][0]?.length ?? 0;
      const outDim = W[0]?.length ?? 0;

      const dZ = preAct.map((row, i) => row.map((z, j) => dH[i][j] * geluGrad(z)));
      const gW = W.map((_, k) =>
        Array.from({ length: outDim }, (_, j) => {
          let s = 0;
          for (let i = 0; i < N; i++) s += combined[i][k] * dZ[i][j];
          return s;
        })
      );
      const gB = Array.from({ length: outDim }, (_, j) => dZ.reduce((acc, row) => acc + row[j], 0));
      layerGrads.unshift([gW.flat(), gB]);

      if (l === 0) break; // no gradient needed w.r.t. the input features
      const dComb = dZ.map((row) =>
        W.map((wk) => row.reduce((acc, dz, j) => acc + dz * wk[j], 0))
      );
      const dIn: number[][] = dComb.map((row) => row.slice(0, inDim));
      for (let e = 0; e < src.length; e++) {
        const denom = Math.max(c.counts[dst[e]], 1);
        for (let f = 0; f < inDim; f++) dIn[src[e]][f] += dComb[dst[e]][inDim + f] / denom;
      }
      dH = dIn;
    }

    return {
      loss,
      flat: [...layerGrads.flat(), gWFail, [gBFail], gWCong, [gBCong]],
    };
  }

  predict(
    nodeFeatures: number[][],
    edgeIndex: EdgeIndex
  ): { failureRisk: number[]; congestionRisk: number[] } {
    const c = this.forwardCached(nodeFeatures, edgeIndex);
    return {
      failureRisk: c.failLogits.map((z) => Number(sigmoid(z).toFixed(4))),
      congestionRisk: c.congLogits.map((z) => Number(sigmoid(z).toFixed(4))),
    };
  }
}
