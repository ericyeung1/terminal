// Stage 2 foundation module: lightweight in-process metrics registry.

const counters = new Map();
const gauges = new Map();
const durations = new Map();

const DURATION_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

function labelKey(labels = {}) {
  const entries = Object.entries(labels)
    .filter(([, value]) => value !== undefined && value !== null)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? JSON.stringify(entries) : '';
}

function metricKey(name, labels) {
  return `${name}|${labelKey(labels)}`;
}

function ensureDuration(name, labels) {
  const key = metricKey(name, labels);
  if (!durations.has(key)) {
    durations.set(key, {
      name,
      labels,
      count: 0,
      sum: 0,
      min: Number.POSITIVE_INFINITY,
      max: 0,
      buckets: Object.fromEntries(DURATION_BUCKETS_MS.map((bucket) => [bucket, 0])),
    });
  }
  return durations.get(key);
}

export const metrics = {
  increment(name, labels = {}, value = 1) {
    const key = metricKey(name, labels);
    const current = counters.get(key) ?? { name, labels, value: 0 };
    current.value += value;
    counters.set(key, current);
  },

  setGauge(name, value, labels = {}) {
    gauges.set(metricKey(name, labels), { name, labels, value });
  },

  observeDuration(name, durationMs, labels = {}) {
    const metric = ensureDuration(name, labels);
    const ms = Number(durationMs) || 0;
    metric.count += 1;
    metric.sum += ms;
    metric.min = Math.min(metric.min, ms);
    metric.max = Math.max(metric.max, ms);

    for (const bucket of DURATION_BUCKETS_MS) {
      if (ms <= bucket) metric.buckets[bucket] += 1;
    }
  },

  startTimer(name, labels = {}) {
    const startedAt = process.hrtime.bigint();
    return () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
      metrics.observeDuration(name, durationMs, labels);
      return durationMs;
    };
  },

  snapshot() {
    return {
      counters: Object.fromEntries(counters.values().map((metric) => [metricKey(metric.name, metric.labels), metric])),
      gauges: Object.fromEntries(gauges.values().map((metric) => [metricKey(metric.name, metric.labels), metric])),
      durations: Object.fromEntries(durations.values().map((metric) => [metricKey(metric.name, metric.labels), metric])),
    };
  },

  reset() {
    counters.clear();
    gauges.clear();
    durations.clear();
  },
};

export default metrics;
