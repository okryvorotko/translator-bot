import test from "node:test";
import assert from "node:assert/strict";
import { pacificDayStart, readGeminiQuota, readGeminiTokenQuota, QuotaMonitoringError } from "../src/quota.js";

const now = new Date("2026-11-28T12:00:00Z");
const label = "GenerateRequestsPerDayPerProjectPerModel-FreeTier";
const point = (value, endTime = now.toISOString()) => ({ value: { int64Value: String(value) }, interval: { endTime } });
const limitSeries = (value = 500) => ({ metric: { labels: { limit_name: label } }, points: [point(value)] });
const usageSeries = (...values) => ({ metricKind: "DELTA", points: values.map((value) => point(value)) });

test("daily reset uses Pacific midnight across winter, summer, and DST transition days", () => {
  for (const [input, expected] of [
    ["2026-11-28T12:00:00Z", "2026-11-28T08:00:00.000Z"],
    ["2026-07-01T12:00:00Z", "2026-07-01T07:00:00.000Z"],
    ["2026-11-28T07:00:00Z", "2026-11-27T08:00:00.000Z"],
    ["2026-03-08T12:00:00Z", "2026-03-08T08:00:00.000Z"],
    ["2026-11-01T12:00:00Z", "2026-11-01T07:00:00.000Z"],
  ]) assert.equal(pacificDayStart(new Date(input)).toISOString(), expected);
});

test("reads Google's actual limit and sums project usage, including pagination", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (rawUrl, options) => {
    const url = new URL(rawUrl);
    calls.push(url);
    assert.equal(options.headers.Authorization, "Bearer monitoring-token");
    assert.equal(url.searchParams.get("view"), "FULL");
    assert.match(url.searchParams.get("filter"), /model = "gemini-3.5-flash-lite"/);
    if (url.searchParams.get("filter").includes('/limit"')) return Response.json({ timeSeries: [limitSeries(600)] });
    assert.equal(url.searchParams.get("interval.startTime"), "2026-11-28T08:00:00.000Z");
    assert.match(url.searchParams.get("filter"), new RegExp(label));
    return url.searchParams.has("pageToken") ? Response.json({ timeSeries: [usageSeries(5)] })
      : Response.json({ timeSeries: [usageSeries(20, 30)], nextPageToken: "next" });
  });
  const report = await readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "monitoring-token", now);
  assert.equal(report.limit, 600);
  assert.equal(report.used, 55);
  assert.equal(report.remaining, 545);
  assert.equal(report.observedAt.toISOString(), now.toISOString());
  assert.equal(calls.length, 3);
});

test("missing usage remains unknown instead of claiming the whole allowance is available", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => Response.json({ timeSeries: url.includes("%2Flimit") ? [limitSeries()] : [] }));
  const report = await readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "token", now);
  assert.equal(report.limit, 500);
  assert.equal(report.used, null);
  assert.equal(report.remaining, null);
});

test("missing, out-of-window, malformed, or conflicting limit metrics are rejected", async (t) => {
  for (const series of [[], [{ ...limitSeries(), points: [point(500, "2026-11-20T11:00:00Z")] }],
    [limitSeries(500), limitSeries(600)], [limitSeries(-1)]]) {
    t.mock.method(globalThis, "fetch", async () => Response.json({ timeSeries: series }));
    await assert.rejects(readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "token", now));
    t.mock.restoreAll();
  }
});

test("older limit samples remain usable with their timestamp when no fresh limit sample is emitted", async (t) => {
  t.mock.method(globalThis, "fetch", async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.searchParams.get("filter").includes('/limit"')) {
      assert.equal(url.searchParams.get("interval.startTime"), "2026-11-21T12:00:00.000Z");
      return Response.json({ timeSeries: [{ ...limitSeries(), points: [point(500, "2026-11-28T08:22:40Z")] }] });
    }
    assert.equal(url.searchParams.get("interval.startTime"), "2026-11-28T08:00:00.000Z");
    return Response.json({ timeSeries: [usageSeries(75)] });
  });
  const quota = await readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "token", now);
  assert.equal(quota.remaining, 425);
  assert.equal(quota.limitObservedAt.toISOString(), "2026-11-28T08:22:40.000Z");
});

test("monitoring permission errors do not become a fabricated quota balance", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 403 }));
  await assert.rejects(readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "token", now), /403/);
});

test("monitoring errors distinguish IAM, disabled API, and billing without echoing API response text", async (t) => {
  for (const [reason, expectedCode] of [
    [undefined, "MONITORING_PERMISSION_DENIED"],
    ["SERVICE_DISABLED", "MONITORING_API_DISABLED"],
    ["BILLING_DISABLED", "MONITORING_REQUIRES_BILLING"],
  ]) {
    t.mock.method(globalThis, "fetch", async () => Response.json({
      error: { message: "raw private diagnostic content", details: reason ? [{ reason }] : [] },
    }, { status: 403 }));
    await assert.rejects(readGeminiQuota("gemini-project", "gemini-3.5-flash-lite", "token", now), (error) => {
      assert.ok(error instanceof QuotaMonitoringError);
      assert.equal(error.code, expectedCode);
      assert.equal(error.status, 403);
      assert.doesNotMatch(error.message, /raw private/);
      return true;
    });
    t.mock.restoreAll();
  }
});

const minuteLabel = "GenerateContentInputTokensPerModelPerMinute-FreeTier";
const dayLabel = "GenerateContentInputTokensPerModelPerDay-FreeTier";
const tokenLimit = (name, value) => ({ metric: { labels: { limit_name: name } }, points: [point(value)] });
const tokenUsage = (name, points) => ({ metric: { labels: { limit_name: name } }, metricKind: "DELTA", points });

test("token report distinguishes per-minute headroom from daily usage and handles unlimited int64", async (t) => {
  t.mock.method(globalThis, "fetch", async (rawUrl) => {
    const url = new URL(rawUrl);
    if (url.searchParams.get("filter").includes('/limit"')) return Response.json({ timeSeries: [
      tokenLimit(minuteLabel, 250000), tokenLimit(dayLabel, "9223372036854775807"),
    ] });
    if (url.searchParams.has("aggregation.alignmentPeriod")) {
      assert.equal(url.searchParams.get("aggregation.alignmentPeriod"), "60s");
      assert.equal(url.searchParams.get("aggregation.perSeriesAligner"), "ALIGN_SUM");
    }
    assert.equal(url.searchParams.get("interval.startTime"), "2026-11-28T08:00:00.000Z");
    return Response.json({ timeSeries: [
      tokenUsage(minuteLabel, [point(200), point(900, "2026-11-28T11:59:00Z")]),
      tokenUsage(minuteLabel, [point(100)]),
      tokenUsage(dayLabel, [point(1000), point(500)]),
    ] });
  });
  const report = await readGeminiTokenQuota("gemini-project", "gemini-3.5-flash-lite", "token", now);
  assert.equal(report.perMinute.limit, 250000);
  assert.equal(report.perMinute.used, 300);
  assert.equal(report.perMinute.remaining, 249700);
  assert.equal(report.perDay.unlimited, true);
  assert.equal(report.perDay.limit, null);
  assert.equal(report.perDay.used, 1500);
  assert.equal(report.perDay.remaining, null);
});

test("missing token usage is unknown and a missing daily token limit is not inferred", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => Response.json({ timeSeries: url.includes("%2Flimit") ? [tokenLimit(minuteLabel, 250000)] : [] }));
  const report = await readGeminiTokenQuota("gemini-project", "gemini-3.5-flash-lite", "token", now);
  assert.equal(report.perMinute.used, null);
  assert.equal(report.perMinute.remaining, null);
  assert.equal(report.perDay, null);
});

test("finite daily token caps calculate remaining from daily usage only", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => Response.json({ timeSeries: url.includes("%2Flimit")
    ? [tokenLimit(dayLabel, 10000)] : [tokenUsage(dayLabel, [point(400), point(600)])] }));
  const report = await readGeminiTokenQuota("gemini-project", "gemini-3.5-flash-lite", "token", now);
  assert.equal(report.perDay.remaining, 9000);
  assert.equal(report.perMinute, null);
});

test("absent token limits report unavailable rather than using a hard-coded allowance", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(readGeminiTokenQuota("gemini-project", "gemini-3.5-flash-lite", "token", now),
    (error) => error instanceof QuotaMonitoringError && error.code === "TOKEN_QUOTA_MISSING");
});
