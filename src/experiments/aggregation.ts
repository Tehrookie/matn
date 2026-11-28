import type {
  ExperimentManifest,
  ExperimentTrialView,
  CoverageReport,
  CoverageByDimension,
  SliceSummary,
  SliceMetricSummary,
  ParetoFrontItem,
  InputCase,
  RankedObjective,
} from "./types.js";

/**
 * Calculates percentile from sorted non-empty array of numbers (linear interpolation)
 */
function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return Number((sorted[base]! + rest * (sorted[base + 1]! - sorted[base]!)).toFixed(4));
  }
  return Number(sorted[base]!.toFixed(4));
}

function computeStats(values: readonly number[]): SliceMetricSummary {
  if (values.length === 0) {
    return {
      mean: null,
      median: null,
      p50: null,
      p95: null,
      min: null,
      max: null,
    };
  }

  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((acc, v) => acc + v, 0);
  const mean = Number((sum / values.length).toFixed(4));
  const median = quantile(sorted, 0.5);
  const p50 = median;
  const p95 = quantile(sorted, 0.95);
  const min = sorted[0]!;
  const max = sorted[sorted.length - 1]!;

  return {
    mean,
    median,
    p50,
    p95,
    min,
    max,
  };
}

export function computeCoverageReport(
  manifest: ExperimentManifest,
  trials: readonly ExperimentTrialView[],
): CoverageReport {
  const totalPlanned = manifest.inputSet.cases.length * manifest.variants.length * manifest.repetitionCount;
  let executedTrials = 0;
  let succeededTrials = 0;
  let failedTrials = 0;
  type Counts = { planned: number; executed: number; succeeded: number; failed: number; missingMetrics: Record<string, number> };
  const counts = (planned: number): Counts => ({ planned, executed: 0, succeeded: 0, failed: 0,
    missingMetrics: Object.fromEntries(manifest.evaluationContract.metrics.map((metric) => [metric.metricId, planned])) });
  const recordTrial = (bucket: Counts, trial: ExperimentTrialView, succeeded: boolean, failed: boolean) => {
    bucket.executed++;
    if (succeeded) bucket.succeeded++;
    if (failed) bucket.failed++;
    for (const metric of manifest.evaluationContract.metrics) {
      if (trial.evaluationOutcome?.metrics[metric.metricId] != null) bucket.missingMetrics[metric.metricId]!--;
    }
  };

  const byVariantRaw: Record<string, Counts> = {};
  for (const v of manifest.variants) {
    byVariantRaw[v.variantId] = counts(manifest.inputSet.cases.length * manifest.repetitionCount);
  }

  const byCaseRaw: Record<string, Counts> = {};
  for (const c of manifest.inputSet.cases) {
    byCaseRaw[c.caseId] = counts(manifest.variants.length * manifest.repetitionCount);
  }

  const bySliceRaw: Record<string, Record<string, Counts>> = {};

  // Initialize slice dimensions
  for (const c of manifest.inputSet.cases) {
    for (const [dim, val] of Object.entries(c.slices)) {
      if (!bySliceRaw[dim]) bySliceRaw[dim] = {};
      if (!bySliceRaw[dim][val]) {
        bySliceRaw[dim][val] = counts(0);
      }
      const increment = manifest.variants.length * manifest.repetitionCount;
      bySliceRaw[dim][val]!.planned += increment;
      for (const metric of manifest.evaluationContract.metrics) bySliceRaw[dim][val]!.missingMetrics[metric.metricId]! += increment;
    }
  }

  for (const trial of trials) {
    // A Trial parked on a matching Disclosure Approval owns an Operation Run but has
    // not executed yet, so it is neither executed, succeeded, nor failed.
    if (trial.status === "AwaitingApproval" || trial.status === "Held") continue;
    if (!trial.operationRunId && !trial.workflowRunId && trial.status !== "Succeeded" && trial.status !== "Failed") continue;
    executedTrials++;

    const isSucceeded = trial.executionOutcome?.status === "Succeeded";
    const isFailed = trial.executionOutcome?.status === "Failed" || trial.status === "Failed";

    if (isSucceeded) succeededTrials++;
    if (isFailed) failedTrials++;

    if (byVariantRaw[trial.variantId]) recordTrial(byVariantRaw[trial.variantId]!, trial, isSucceeded, isFailed);

    if (byCaseRaw[trial.caseId]) recordTrial(byCaseRaw[trial.caseId]!, trial, isSucceeded, isFailed);

    // Find input case for slice tracking
    const c = manifest.inputSet.cases.find((candidate) => candidate.caseId === trial.caseId);
    if (c) {
      for (const [dim, val] of Object.entries(c.slices)) {
        const sliceBucket = bySliceRaw[dim]?.[val];
        if (sliceBucket) {
          recordTrial(sliceBucket, trial, isSucceeded, isFailed);
        }
      }
    }
  }

  const toDimension = (raw: Counts): CoverageByDimension => ({
    planned: raw.planned,
    executed: raw.executed,
    succeeded: raw.succeeded,
    failed: raw.failed,
    coveragePercentage: raw.planned > 0 ? Number(((raw.executed / raw.planned) * 100).toFixed(1)) : 0,
    missingMetrics: raw.missingMetrics,
  });

  const byVariant: Record<string, CoverageByDimension> = {};
  for (const [k, v] of Object.entries(byVariantRaw)) {
    byVariant[k] = toDimension(v);
  }

  const byCase: Record<string, CoverageByDimension> = {};
  for (const [k, v] of Object.entries(byCaseRaw)) {
    byCase[k] = toDimension(v);
  }

  const bySlice: Record<string, Record<string, CoverageByDimension>> = {};
  for (const [dim, vals] of Object.entries(bySliceRaw)) {
    bySlice[dim] = {};
    for (const [val, counts] of Object.entries(vals)) {
      bySlice[dim][val] = toDimension(counts);
    }
  }

  return {
    totalPlannedTrials: totalPlanned,
    executedTrials,
    succeededTrials,
    failedTrials,
    coveragePercentage: totalPlanned > 0 ? Number(((executedTrials / totalPlanned) * 100).toFixed(1)) : 0,
    byVariant,
    byCase,
    bySlice,
  };
}

/**
 * Aggregates repetitions within each input case first, then aggregates across cases per slice.
 * Never creates an implicit overall score.
 */
export function computeSliceSummaries(
  manifest: ExperimentManifest,
  trials: readonly ExperimentTrialView[],
): SliceSummary[] {
  // Step 1: Pre-aggregate repetitions within each (caseId, variantId) cell
  // JSON tuples avoid collisions when caller-defined IDs contain punctuation.
  const cellTrials = new Map<string, ExperimentTrialView[]>();
  for (const t of trials) {
    const key = JSON.stringify([t.caseId, t.variantId]);
    let list = cellTrials.get(key);
    if (!list) {
      list = [];
      cellTrials.set(key, list);
    }
    list.push(t);
  }

  interface CaseCellSummary {
    caseId: string;
    variantId: string;
    trialCount: number;
    succeededCount: number;
    failedCount: number;
    metrics: Record<string, number | null>;
  }

  const caseCellSummaries = new Map<string, CaseCellSummary>();

  for (const [key, tList] of cellTrials.entries()) {
    const [caseId, variantId] = JSON.parse(key) as [string, string];
    let succeededCount = 0;
    let failedCount = 0;

    // Gather metric values across repetitions
    const metricRepValues: Record<string, number[]> = {};
    for (const def of manifest.evaluationContract.metrics) {
      metricRepValues[def.metricId] = [];
    }

    for (const t of tList) {
      if (t.executionOutcome?.status === "Succeeded") {
        succeededCount++;
      } else if (t.executionOutcome?.status === "Failed" || t.status === "Failed") {
        failedCount++;
      }

      if (t.evaluationOutcome?.metrics) {
        for (const [mId, val] of Object.entries(t.evaluationOutcome.metrics)) {
          if (val !== null && val !== undefined) {
            metricRepValues[mId] = metricRepValues[mId] || [];
            metricRepValues[mId]!.push(val);
          }
        }
      }
    }

    // Aggregate repetitions inside input case (median of repetitions)
    const aggregatedMetrics: Record<string, number | null> = {};
    for (const def of manifest.evaluationContract.metrics) {
      const vals = metricRepValues[def.metricId] ?? [];
      if (vals.length > 0) {
        vals.sort((a, b) => a - b);
        aggregatedMetrics[def.metricId] = quantile(vals, 0.5);
      } else {
        aggregatedMetrics[def.metricId] = null;
      }
    }

    caseCellSummaries.set(key, {
      caseId,
      variantId,
      trialCount: tList.length,
      succeededCount,
      failedCount,
      metrics: aggregatedMetrics,
    });
  }

  // Step 2: Define slices to evaluate
  // Always include the "all" slice dimension, plus all slice keys defined on input cases
  const sliceDefinitions = new Map<string, Set<string>>();
  sliceDefinitions.set("all", new Set(["all"]));

  for (const c of manifest.inputSet.cases) {
    for (const [dim, val] of Object.entries(c.slices)) {
      let set = sliceDefinitions.get(dim);
      if (!set) {
        set = new Set();
        sliceDefinitions.set(dim, set);
      }
      set.add(val);
    }
  }

  const summaries: SliceSummary[] = [];

  for (const [dim, vals] of sliceDefinitions.entries()) {
    for (const val of vals) {
      // Find matching cases for this slice
      const matchingCases = manifest.inputSet.cases.filter((c) => {
        if (dim === "all") return true;
        return c.slices[dim] === val;
      });

      for (const variant of manifest.variants) {
        let totalTrials = 0;
        let succeededTrials = 0;
        let failedTrials = 0;
        const missingMetricsCount: Record<string, number> = {};
        for (const def of manifest.evaluationContract.metrics) {
          missingMetricsCount[def.metricId] = 0;
        }

        const caseMetricValues: Record<string, number[]> = {};
        for (const def of manifest.evaluationContract.metrics) {
          caseMetricValues[def.metricId] = [];
        }

        for (const c of matchingCases) {
          const cell = caseCellSummaries.get(JSON.stringify([c.caseId, variant.variantId]));
          if (cell) {
            totalTrials += cell.trialCount;
            succeededTrials += cell.succeededCount;
            failedTrials += cell.failedCount;

            for (const def of manifest.evaluationContract.metrics) {
              const metricVal = cell.metrics[def.metricId];
              const caseTrials = cellTrials.get(JSON.stringify([c.caseId, variant.variantId])) ?? [];
              missingMetricsCount[def.metricId] = (missingMetricsCount[def.metricId] ?? 0)
                + manifest.repetitionCount - caseTrials.filter((trial) => trial.evaluationOutcome?.metrics[def.metricId] != null).length;
              if (metricVal !== null && metricVal !== undefined) {
                caseMetricValues[def.metricId]!.push(metricVal);
              }
            }
          } else {
            // Case was not executed for this variant yet
            for (const def of manifest.evaluationContract.metrics) {
              missingMetricsCount[def.metricId] = (missingMetricsCount[def.metricId] ?? 0) + manifest.repetitionCount;
            }
          }
        }

        const sliceMetrics: Record<string, SliceMetricSummary> = {};
        for (const def of manifest.evaluationContract.metrics) {
          sliceMetrics[def.metricId] = computeStats(caseMetricValues[def.metricId] ?? []);
        }

        summaries.push({
          sliceDimension: dim,
          sliceValue: val,
          variantId: variant.variantId,
          caseCount: matchingCases.length,
          trialCount: totalTrials,
          succeededTrialCount: succeededTrials,
          failedTrialCount: failedTrials,
          missingMetricsCount,
          metrics: sliceMetrics,
        });
      }
    }
  }

  return summaries;
}

/**
 * Computes Pareto Front over ranked objectives.
 * Variant A dominates Variant B if:
 *  - A is at least as good as B in all objectives
 *  - A is strictly better than B in at least one objective
 */
export function computeParetoFront(
  sliceSummaries: readonly SliceSummary[],
  rankedObjectives: readonly RankedObjective[],
): ParetoFrontItem[] {
  // Use the "all" slice summaries
  const allSlices = sliceSummaries.filter((s) => s.sliceDimension === "all");
  if (allSlices.length === 0 || rankedObjectives.length === 0) {
    return allSlices.map((s) => ({
      variantId: s.variantId,
      metrics: Object.fromEntries(
        Object.entries(s.metrics).map(([k, v]) => [k, v.median]),
      ),
      dominated: false,
    }));
  }

  const items = allSlices.map((s) => {
    const metrics: Record<string, number | null> = {};
    for (const obj of rankedObjectives) {
      metrics[obj.metricId] = s.metrics[obj.metricId]?.median ?? null;
    }
    return {
      variantId: s.variantId,
      metrics,
      dominated: false,
    };
  });

  for (let i = 0; i < items.length; i++) {
    for (let j = 0; j < items.length; j++) {
      if (i === j) continue;
      const a = items[i]!;
      const b = items[j]!;

      // Check if B dominates A
      let bAtLeastAsGood = true;
      let bStrictlyBetter = false;

      for (const obj of rankedObjectives) {
        const aVal = a.metrics[obj.metricId];
        const bVal = b.metrics[obj.metricId];

        // If B has missing metric, B cannot dominate A
        if (bVal === null || bVal === undefined) {
          bAtLeastAsGood = false;
          break;
        }

        // If A has missing metric, but B has a valid metric, B is strictly better
        if (aVal === null || aVal === undefined) {
          bStrictlyBetter = true;
          continue;
        }

        if (obj.direction === "minimize") {
          if (bVal > aVal) bAtLeastAsGood = false;
          if (bVal < aVal) bStrictlyBetter = true;
        } else {
          if (bVal < aVal) bAtLeastAsGood = false;
          if (bVal > aVal) bStrictlyBetter = true;
        }
      }

      if (bAtLeastAsGood && bStrictlyBetter) {
        a.dominated = true;
        break;
      }
    }
  }

  return items;
}
