import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyAgyError,
  classifyModelBucket,
  parseUsageJson,
  parseUsagePayload,
  resolveRoutingBucket,
} from "../core/quota.js";
import { redactAndTrim, redactSecrets } from "../core/redact.js";
import { computeEffectiveRemainingPct } from "../core/router.js";
import { REAL_USAGE_PAYLOAD } from "./fakes.js";

const FIXED_NOW_MS = Date.UTC(2026, 11, 26, 6, 0, 0);

test("parses the captured agy usage --json fixture with disabled 3p-5h and 0% 3p-weekly", () => {
  const parsed = parseUsageJson(JSON.stringify(REAL_USAGE_PAYLOAD), FIXED_NOW_MS);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) {
    return;
  }
  const snapshot = parsed.snapshot;
  assert.equal(snapshot.gemini5h.remainingPct, 41.15);
  assert.equal(snapshot.gemini5h.resetAt, "2026-12-26T10:27:56Z");
  assert.equal(snapshot.gemini5h.disabled, false);
  assert.equal(snapshot.geminiWeekly.remainingPct, 5.75);
  assert.equal(snapshot.geminiWeekly.resetAt, "2026-12-26T23:09:46Z");
  assert.equal(snapshot.geminiWeekly.disabled, false);
  assert.equal(snapshot.thirdParty5h.disabled, true);
  assert.equal(snapshot.thirdParty5h.remainingPct, 100);
  assert.equal(snapshot.thirdParty5h.resetAt, null);
  assert.equal(snapshot.thirdPartyWeekly.remainingPct, 0);
  assert.equal(snapshot.thirdPartyWeekly.resetAt, "2026-12-30T22:46:22Z");
  assert.equal(snapshot.fetchedAt, "2026-12-26T06:00:00.000Z");
  assert.equal(computeEffectiveRemainingPct(snapshot, "gemini"), 5.75);
  assert.equal(computeEffectiveRemainingPct(snapshot, "3p"), 0);
});

test("parses Business Gemini-only and weekly-only Starter usage payloads with disabled omitted windows", () => {
  const business = parseUsagePayload(
    {
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.82, reset_time: "2026-12-26T11:00:00Z" },
                { id: "gemini-weekly", remaining_fraction: 0.91, reset_time: "2027-01-02T00:00:00Z" },
              ],
            },
          ],
        },
      },
    },
    FIXED_NOW_MS,
  );
  assert.equal(business.ok, true);
  if (business.ok) {
    assert.equal(business.snapshot.gemini5h.remainingPct, 82);
    assert.equal(business.snapshot.geminiWeekly.remainingPct, 91);
    assert.equal(business.snapshot.thirdParty5h.disabled, true);
    assert.equal(business.snapshot.thirdPartyWeekly.disabled, true);
    assert.equal(computeEffectiveRemainingPct(business.snapshot, "gemini"), 82);
    assert.equal(computeEffectiveRemainingPct(business.snapshot, "3p"), 0);
  }

  const starter = parseUsagePayload(
    {
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", remaining_fraction: 0.65, reset_time: "2027-01-02T00:00:00Z" },
              ],
            },
          ],
        },
      },
    },
    FIXED_NOW_MS,
  );
  assert.equal(starter.ok, true);
  if (starter.ok) {
    assert.equal(starter.snapshot.gemini5h.disabled, true);
    assert.equal(starter.snapshot.geminiWeekly.remainingPct, 65);
    assert.equal(starter.snapshot.thirdParty5h.disabled, true);
    assert.equal(starter.snapshot.thirdPartyWeekly.disabled, true);
    assert.equal(computeEffectiveRemainingPct(starter.snapshot, "gemini"), 65);
    assert.equal(computeEffectiveRemainingPct(starter.snapshot, "3p"), 0);
  }
});

test("rejects malformed usage payloads instead of silently treating them as zero", () => {
  assert.equal(parseUsageJson("{not-json", FIXED_NOW_MS).ok, false);
  const missingBucket = parseUsagePayload(
    { command: { data: { groups: [{ buckets: [{ id: "gemini-5h", remaining_fraction: 0.5 }] }] } } },
    FIXED_NOW_MS,
  );
  assert.equal(missingBucket.ok, false);
  if (!missingBucket.ok) {
    assert.match(missingBucket.error, /missing quota bucket: gemini-weekly/);
  }
  const truncated3p = parseUsagePayload(
    {
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.8 },
                { id: "gemini-weekly", remaining_fraction: 0.9 },
                { id: "3p-5h", remaining_fraction: 0.5 },
              ],
            },
          ],
        },
      },
    },
    FIXED_NOW_MS,
  );
  assert.equal(truncated3p.ok, false);
  if (!truncated3p.ok) {
    assert.match(truncated3p.error, /missing quota bucket: 3p-weekly/);
  }
  const outOfRange = parseUsagePayload(
    {
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 1.5 },
                { id: "gemini-weekly", remaining_fraction: 0.5 },
                { id: "3p-5h", remaining_fraction: 0 },
                { id: "3p-weekly", remaining_fraction: 0 },
              ],
            },
          ],
        },
      },
    },
    FIXED_NOW_MS,
  );
  assert.equal(outOfRange.ok, false);
  const duplicate = parseUsagePayload(
    {
      command: {
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.1 },
                { id: "gemini-5h", remaining_fraction: 0.2 },
                { id: "gemini-weekly", remaining_fraction: 0.5 },
                { id: "3p-5h", remaining_fraction: 0 },
                { id: "3p-weekly", remaining_fraction: 0 },
              ],
            },
          ],
        },
      },
    },
    FIXED_NOW_MS,
  );
  assert.equal(duplicate.ok, false);
});

test("classifies models into Gemini and third-party quota buckets", () => {
  assert.equal(classifyModelBucket("claude-opus-5-5"), "3p");
  assert.equal(classifyModelBucket("claude-sonnet-5-5-high"), "3p");
  assert.equal(classifyModelBucket("gpt-5.2"), "3p");
  assert.equal(classifyModelBucket("openai/gpt-5.1"), "3p");
  assert.equal(classifyModelBucket("gemini-4-neon"), "gemini");
  assert.equal(classifyModelBucket("google/gemini-4-carbon"), "gemini");
  assert.equal(classifyModelBucket("orchestrator-neon"), "gemini");
  assert.equal(classifyModelBucket("orchestrator"), "gemini");
  assert.equal(classifyModelBucket("unknown-model"), "gemini");
  assert.equal(resolveRoutingBucket("auto", "claude-opus-5-5"), "3p");
  assert.equal(resolveRoutingBucket("auto", "gemini-4-neon"), "gemini");
  assert.equal(resolveRoutingBucket("auto", null), "gemini");
  assert.equal(resolveRoutingBucket("3p", "gemini-4-neon"), "3p");
});

test("classifies 429/quota exhaustion as cooldown-eligible rate limits", () => {
  const samples = [
    "HTTP 429 Too Many Requests",
    "RESOURCE_EXHAUSTED: quota exceeded for this project",
    "You have hit your weekly limit, it refreshes in 4 days",
    "rate limit exceeded, slow down",
    "too many requests",
  ];
  for (const sample of samples) {
    const classification = classifyAgyError(sample, 1);
    assert.equal(classification.kind, "rate_limit", sample);
    assert.equal(classification.failoverEligible, true, sample);
    assert.equal(classification.cooldownEligible, true, sample);
  }
});

test("classifies TOS_VIOLATION, VALIDATION_REQUIRED, authentication, and transient errors", () => {
  const tos = classifyAgyError("TOS_VIOLATION detected on this account", 1);
  assert.equal(tos.kind, "tos_violation");
  assert.equal(tos.failoverEligible, false);
  assert.equal(tos.cooldownEligible, false);

  const validation = classifyAgyError("VALIDATION_REQUIRED: please verify your account", 1);
  assert.equal(validation.kind, "validation_required");
  assert.equal(validation.failoverEligible, false);

  const authentication = classifyAgyError("401 unauthenticated: login required", 1);
  assert.equal(authentication.kind, "authentication");
  assert.equal(authentication.failoverEligible, true);

  const transient = classifyAgyError("503 Service Unavailable: upstream timed out", 1);
  assert.equal(transient.kind, "transient");
  assert.equal(transient.failoverEligible, true);
  assert.equal(transient.cooldownEligible, false);

  const unknown = classifyAgyError("something odd happened", 7);
  assert.equal(unknown.kind, "unknown");
  assert.equal(unknown.failoverEligible, false);
  assert.match(unknown.summary, /something odd/);
});

test("redacts OAuth codes and tokens before error summaries are produced or truncated", () => {
  const raw = [
    "429 rate limit",
    "Authorization: Bearer ya29.secret-access-token-value",
    "url?code=4/0AbCdEfGhIjKlMnOpQrStUvWxYz&state=secret-state-value",
    "access_token=1//0gSecretRefreshToken",
  ].join(" ");
  const redacted = redactSecrets(raw);
  for (const secret of ["ya29.secret", "4/0AbCdEf", "secret-state-value", "1//0gSecret"]) {
    assert.equal(redacted.includes(secret), false, `leaked ${secret}`);
  }
  const trimmed = redactAndTrim(raw, 60);
  assert.equal(trimmed.includes("ya29.secret"), false);
  assert.equal(trimmed.includes("4/0AbCdEf"), false);
  assert.equal(trimmed.endsWith("..."), true);
  const classification = classifyAgyError(`429 quota exhausted token=super-secret-value-${"x".repeat(500)}`, 1);
  assert.equal(classification.summary.includes("super-secret-value"), false);
  assert.equal([...classification.summary].length <= 403, true);
});

test("redacts proxy userinfo and 4/1 or 1// OAuth codes, and classifies tail markers after redaction", () => {
  const raw = [
    "proxy http://alice:supersecret@10.0.0.8:8080 failed",
    "socks5h://bob:hunter2@proxy.example:1080",
    "code=4/1AbCdEfGhIjKlMnOpQr",
    "bare 4/1ZyXwVuTsRqPoNmLkJiHgFe",
    "refresh 1//1RefreshTokenValue123456",
  ].join(" ");
  const redacted = redactSecrets(raw);
  for (const secret of ["alice", "supersecret", "bob", "hunter2", "4/1AbCdEf", "4/1ZyXwVu", "1//1Refresh"]) {
    assert.equal(redacted.includes(secret), false, `leaked ${secret}`);
  }
  assert.equal(redacted.includes("http://[REDACTED]@10.0.0.8:8080"), true);
  assert.equal(redacted.includes("socks5h://[REDACTED]@proxy.example:1080"), true);

  const tailRateLimit = classifyAgyError(`${"x".repeat(600)} HTTP 429 Too Many Requests`, 1);
  assert.equal(tailRateLimit.kind, "rate_limit");
  assert.equal([...tailRateLimit.summary].length <= 403, true);

  const tailTos = classifyAgyError(`${"y".repeat(500)} TOS_VIOLATION detected`, 1);
  assert.equal(tailTos.kind, "tos_violation");

  assert.equal(classifyAgyError("error code: 429 Too Many Requests", 1).kind, "rate_limit");
  assert.equal(classifyAgyError("⚠ 5-hour third-party usage_limit_reached.", 1).kind, "rate_limit");
  assert.equal(classifyAgyError("⚠ 5-hour third-party usage-limit-reached.", 1).kind, "rate_limit");
});
