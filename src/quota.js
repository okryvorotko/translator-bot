const REQUEST_METRIC = "generativelanguage.googleapis.com/quota/generate_content_free_tier_requests";
const TOKEN_METRIC = "generativelanguage.googleapis.com/quota/generate_content_free_tier_input_token_count";
const LIMIT_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

export class QuotaMonitoringError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// Daily Gemini quotas reset at midnight in America/Los_Angeles, including DST.
export function pacificDayStart(now) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const parts = Object.fromEntries(formatter.formatToParts(now).map(({ type, value }) => [type, value]));
  const localMidnight = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  let result = localMidnight;
  for (let pass = 0; pass < 3; pass += 1) {
    const local = Object.fromEntries(formatter.formatToParts(new Date(result)).map(({ type, value }) => [type, value]));
    const represented = Date.UTC(Number(local.year), Number(local.month) - 1, Number(local.day), Number(local.hour), Number(local.minute), Number(local.second));
    result += localMidnight - represented;
  }
  return new Date(result);
}

async function readSeries(project, token, filter, start, end, alignMinute = false) {
  const series = [];
  let pageToken;
  do {
    const url = new URL(`https://monitoring.googleapis.com/v3/projects/${project}/timeSeries`);
    url.search = new URLSearchParams({
      filter, "interval.startTime": start.toISOString(), "interval.endTime": end.toISOString(),
      view: "FULL", pageSize: "10000", ...(pageToken ? { pageToken } : {}),
      ...(alignMinute ? { "aggregation.alignmentPeriod": "60s", "aggregation.perSeriesAligner": "ALIGN_SUM" } : {}),
    }).toString();
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      const reasons = new Set((errorBody.error?.details ?? []).map((detail) => detail.reason));
      let code = "MONITORING_UNAVAILABLE";
      let message = `Google Monitoring returned HTTP ${response.status}. Try again later or check AI Studio.`;
      if (reasons.has("BILLING_DISABLED") || reasons.has("BILLING_NOT_ACTIVE")) {
        code = "MONITORING_REQUIRES_BILLING";
        message = "Google requires billing for this Monitoring request. Keep billing disabled and use AI Studio; live quota reporting is unavailable for this project.";
      } else if (reasons.has("SERVICE_DISABLED")) {
        code = "MONITORING_API_DISABLED";
        message = "Cloud Monitoring API is disabled for the request's project. Enable it only if available without enabling billing; otherwise use AI Studio.";
      } else if (response.status === 403) {
        code = "MONITORING_PERMISSION_DENIED";
        message = "Google Monitoring returned 403 Permission Denied. Check the Gemini project ID and grant the bot's Google service account Monitoring Viewer on that project (not only the Google Translate project).";
      } else if (response.status === 401) {
        code = "MONITORING_AUTH_FAILED";
        message = "Google Monitoring rejected the service-account authentication (401). Check the bot's Google service-account credentials.";
      }
      throw new QuotaMonitoringError(code, response.status, message);
    }
    const data = await response.json();
    if (data.executionErrors?.length) throw new Error("Incomplete monitoring response");
    series.push(...(data.timeSeries ?? []));
    pageToken = data.nextPageToken;
  } while (pageToken);
  return series;
}

export async function readGeminiTokenQuota(project, model, token, now = new Date()) {
  if (!/^(?:[a-z][a-z0-9-]{4,61}[a-z0-9]|\d+)$/.test(project) || !/^[a-zA-Z0-9._-]+$/.test(model)) {
    throw new Error("Invalid Gemini project or model");
  }
  const filter = ` AND metric.labels.model = "${model}"`;
  const limits = await readSeries(project, token, `metric.type = "${TOKEN_METRIC}/limit"${filter}`,
    new Date(now.getTime() - LIMIT_LOOKBACK_MS), now);
  const readLimit = (period) => {
    const series = limits.filter((item) => period.test(item.metric?.labels?.limit_name ?? ""));
    if (!series.length) return null;
    const names = [...new Set(series.map((item) => item.metric.labels.limit_name))];
    if (names.length !== 1) throw new Error("Conflicting token quota definitions");
    const points = series.map((item) => item.points?.[0]);
    if (points.some((point) => !point || !Number.isFinite(Date.parse(point.interval?.endTime))
      || now.getTime() - Date.parse(point.interval.endTime) > LIMIT_LOOKBACK_MS)) throw new Error("Missing token limit timestamp");
    const values = points.map((point) => String(point.value?.int64Value ?? point.value?.doubleValue));
    if (new Set(values).size !== 1) throw new Error("Conflicting token quota limits");
    // Google represents an unlimited quota with the maximum signed int64.
    const unlimited = values[0] === "9223372036854775807";
    const limit = unlimited ? null : numericValue(points[0]);
    return { limit, unlimited, limitName: names[0], limitObservedAt: new Date(Math.min(...points.map((point) => Date.parse(point.interval.endTime)))), used: null, remaining: null, observedAt: null };
  };
  const perMinute = readLimit(/PerMinute/i);
  const perDay = readLimit(/PerDay/i);
  if (!perMinute && !perDay) throw new QuotaMonitoringError("TOKEN_QUOTA_MISSING", undefined, "Google returned no input-token limit samples for this model.");
  const usageFilter = `metric.type = "${TOKEN_METRIC}/usage"${filter}`;
  const [dailyUsage, minuteUsage] = await Promise.all([
    perDay ? readSeries(project, token, usageFilter, pacificDayStart(now), now) : [],
    perMinute ? readSeries(project, token, usageFilter, pacificDayStart(now), now, true) : [],
  ]);
  for (const [period, latestOnly] of [[perMinute, true], [perDay, false]]) {
    if (!period) continue;
    const relevant = (latestOnly ? minuteUsage : dailyUsage).filter((series) => series.metric?.labels?.limit_name === period.limitName);
    if (relevant.some((series) => series.metricKind !== "DELTA")) throw new Error("Unexpected token usage metric type");
    const points = relevant.flatMap((series) => series.points ?? []);
    if (!points.length) continue;
    const timestamps = points.map((point) => Date.parse(point.interval?.endTime));
    if (timestamps.some((time) => !Number.isFinite(time))) throw new Error("Invalid token usage timestamp");
    const latest = Math.max(...timestamps);
    const selected = latestOnly ? points.filter((point) => Date.parse(point.interval.endTime) === latest) : points;
    period.used = selected.reduce((total, point) => total + numericValue(point), 0);
    period.remaining = period.unlimited ? null : Math.max(0, period.limit - period.used);
    period.observedAt = new Date(latest);
  }
  return { perMinute, perDay };
}

function numericValue(point) {
  const raw = point.value?.int64Value ?? point.value?.doubleValue;
  const value = raw === undefined ? NaN : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid quota metric value");
  return value;
}

export async function readGeminiQuota(project, model, token, now = new Date()) {
  if (!/^(?:[a-z][a-z0-9-]{4,61}[a-z0-9]|\d+)$/.test(project) || !/^[a-zA-Z0-9._-]+$/.test(model)) {
    throw new Error("Invalid Gemini project or model");
  }
  const modelFilter = ` AND metric.labels.model = "${model}"`;
  const limits = await readSeries(project, token,
    `metric.type = "${REQUEST_METRIC}/limit"${modelFilter}`,
    new Date(now.getTime() - LIMIT_LOOKBACK_MS), now);
  const daily = limits.filter((series) => /PerDay/i.test(series.metric?.labels?.limit_name ?? ""));
  if (!daily.length) throw new QuotaMonitoringError("QUOTA_LIMIT_MISSING", undefined,
    "Google Monitoring returned no daily free-tier limit samples for this model in the last 7 days. Access succeeded, but remaining quota cannot be calculated. Check AI Studio.");
  const points = daily.map((series) => series.points?.[0]);
  if (points.some((point) => !point || now.getTime() - Date.parse(point.interval?.endTime) > LIMIT_LOOKBACK_MS || !Number.isFinite(Date.parse(point.interval?.endTime)))) {
    throw new Error("Daily quota limit samples are missing or outside the reporting window");
  }
  const limitObservedAt = new Date(Math.min(...points.map((point) => Date.parse(point.interval.endTime))));
  const values = points.map(numericValue);
  if (new Set(values).size !== 1) throw new Error("Conflicting daily quota limits");
  const limit = values[0];
  const limitNames = [...new Set(daily.map((series) => series.metric.labels.limit_name))];
  if (limitNames.length !== 1 || !/^[a-zA-Z0-9_-]+$/.test(limitNames[0])) throw new Error("Ambiguous daily quota metric");
  const dayStart = pacificDayStart(now);
  const usage = await readSeries(project, token,
    `metric.type = "${REQUEST_METRIC}/usage"${modelFilter} AND metric.labels.limit_name = "${limitNames[0]}"`, dayStart, now);
  const usagePoints = usage.flatMap((series) => series.points ?? []);
  // Missing telemetry is not evidence of zero usage.
  if (!usagePoints.length) return { limit, limitObservedAt, used: null, remaining: null, dayStart, observedAt: null };
  if (usage.some((series) => series.metricKind !== "DELTA")) throw new Error("Unexpected usage metric type");
  const used = usagePoints.reduce((total, point) => total + numericValue(point), 0);
  const observedAt = new Date(Math.max(...usagePoints.map((point) => Date.parse(point.interval?.endTime))));
  if (!Number.isFinite(observedAt.getTime())) throw new Error("Invalid usage timestamp");
  return { limit, limitObservedAt, used, remaining: Math.max(0, limit - used), dayStart, observedAt };
}
