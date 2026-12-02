#!/usr/bin/env node
/**
 * Read-only environment preflight for ClipFlow.
 *
 * Loads .env / .env.local (without overriding real environment variables), then reports which
 * deployment settings are present and whether they look valid. It never prints secret values,
 * never writes files the user owns, and never makes network calls.
 *
 * Usage:
 *   node scripts/check-env.mjs              # auto: enforces cloud config when VERCEL/CLIPFLOW_CLOUD is set
 *   node scripts/check-env.mjs --cloud      # require Postgres + Blob + signing secret
 *   node scripts/check-env.mjs --billing    # also require a Stripe *test* key + webhook secret
 *   node scripts/check-env.mjs --strict     # warnings become failures
 *   node scripts/check-env.mjs --json       # machine-readable output
 *   node scripts/check-env.mjs --help
 *
 * Exit codes: 0 = no failures, 1 = at least one failure.
 */
import fs from "node:fs";
import process from "node:process";

const argv = new Set(process.argv.slice(2));
if (argv.has("--help") || argv.has("-h")) {
  console.log(
    [
      "ClipFlow environment preflight (read-only)",
      "",
      "  --cloud     require DATABASE_URL/POSTGRES_URL, BLOB_READ_WRITE_TOKEN and STORAGE_SIGNING_SECRET",
      "  --billing   require a Stripe test secret and STRIPE_WEBHOOK_SECRET (live keys always fail)",
      "  --strict    treat warnings as failures",
      "  --json      print JSON instead of the human report",
      "",
      "Loads .env and .env.local without overriding variables already set in the environment.",
    ].join("\n")
  );
  process.exit(0);
}

const wantJson = argv.has("--json");
const strict = argv.has("--strict");
const wantBilling = argv.has("--billing");

// ---------------------------------------------------------------- env loading
function loadEnvFile(file) {
  if (!fs.existsSync(file)) return false;
  let loaded = false;
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment >= 0) value = value.slice(0, comment).trim();
    }
    process.env[key] = value;
    loaded = true;
  }
  return loaded;
}

const loadedFiles = [".env", ".env.local"].filter((f) => loadEnvFile(f));

// ---------------------------------------------------------------- helpers
function valueOf(...names) {
  for (const name of names) {
    const v = process.env[name];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return "";
}

function mask(v) {
  if (!v) return "(unset)";
  if (v.length <= 8) return `${"*".repeat(v.length)} (len ${v.length})`;
  return `${v.slice(0, 4)}…${v.slice(-2)} (len ${v.length})`;
}

const checks = [];
function record(level, name, detail) {
  checks.push({ level, name, detail });
}

// ---------------------------------------------------------------- cloud config
const dbUrl = valueOf("DATABASE_URL", "POSTGRES_URL");
const blobToken = valueOf("BLOB_READ_WRITE_TOKEN");
const signingSecret = valueOf("STORAGE_SIGNING_SECRET");
const geminiKey = valueOf("GEMINI_API_KEY");
const stripeKey = valueOf("STRIPE_SECRET_KEY");
const stripeWebhook = valueOf("STRIPE_WEBHOOK_SECRET");
const onVercel = !!process.env.VERCEL;
const cloudRequired = onVercel || process.env.CLIPFLOW_CLOUD === "1" || argv.has("--cloud");

if (dbUrl) {
  if (/^postgres(ql)?:\/\//i.test(dbUrl)) {
    record("ok", "DATABASE_URL", `Postgres URL set (${mask(dbUrl)})`);
  } else {
    record("fail", "DATABASE_URL", "set but is not a postgres:// or postgresql:// URL");
  }
} else {
  record(
    cloudRequired ? "fail" : "info",
    "DATABASE_URL",
    cloudRequired ? "missing — cloud mode needs Postgres (Neon/Supabase)" : "unset — local disk mode"
  );
}

if (blobToken) {
  if (blobToken.startsWith("vercel_blob_rw_")) {
    record("ok", "BLOB_READ_WRITE_TOKEN", `Vercel Blob token set (${mask(blobToken)})`);
  } else {
    record("warn", "BLOB_READ_WRITE_TOKEN", "set but does not look like a vercel_blob_rw_ token");
  }
} else {
  record(
    cloudRequired ? "fail" : "info",
    "BLOB_READ_WRITE_TOKEN",
    cloudRequired ? "missing — media would live only in /tmp" : "unset — local disk mode"
  );
}

if (signingSecret) {
  if (signingSecret.length >= 16) {
    record("ok", "STORAGE_SIGNING_SECRET", `fixed secret set (${mask(signingSecret)})`);
  } else {
    record("fail", "STORAGE_SIGNING_SECRET", "too short — use at least 32 random characters");
  }
} else if (cloudRequired) {
  record("fail", "STORAGE_SIGNING_SECRET", "missing — signed /storage links would break across instances");
} else {
  record("warn", "STORAGE_SIGNING_SECRET", "unset — the server will generate one and save it to .env.local");
}

const cloudEnabled = cloudRequired && !!dbUrl && !!blobToken && !!signingSecret;
if (onVercel) record("info", "platform", "Vercel detected (VERCEL is set)");
if (cloudEnabled) {
  record("ok", "cloud mode", "enabled — db in Postgres, media in Blob, direct uploads on");
} else if (cloudRequired) {
  record("fail", "cloud mode", "requested but incomplete — the app would fall back to ephemeral disk");
} else {
  record("info", "cloud mode", "off — local disk storage");
}

// ---------------------------------------------------------------- AI
if (geminiKey) {
  record("ok", "GEMINI_API_KEY", `set (${mask(geminiKey)})`);
} else {
  record("warn", "GEMINI_API_KEY", "unset — transcription, clip discovery and the AI director are disabled");
}
record("info", "paid AI video", process.env.VEO_ENABLED === "1" || process.env.RUNNINGHUB_API_KEY
  ? "configured — this can spend money; enable only when intended"
  : "off (no VEO_ENABLED/RUNNINGHUB_API_KEY)");

// ---------------------------------------------------------------- limits
const maxMb = valueOf("CLIPFLOW_MAX_UPLOAD_MB");
if (maxMb) {
  record(
    Number.isFinite(Number(maxMb)) && Number(maxMb) > 0 ? "ok" : "fail",
    "CLIPFLOW_MAX_UPLOAD_MB",
    Number.isFinite(Number(maxMb)) && Number(maxMb) > 0 ? maxMb : "must be a positive number"
  );
}
const ttl = valueOf("STORAGE_URL_TTL_SECONDS");
if (ttl) {
  record(
    Number.isFinite(Number(ttl)) && Number(ttl) > 0 ? "ok" : "warn",
    "STORAGE_URL_TTL_SECONDS",
    Number.isFinite(Number(ttl)) && Number(ttl) > 0 ? `${ttl}s` : "not a positive number — default will be used"
  );
}

// ---------------------------------------------------------------- billing
if (stripeKey) {
  if (/^(sk|rk)_live_/.test(stripeKey)) {
    record("fail", "STRIPE_SECRET_KEY", "LIVE key detected — refusing to proceed; use a test key (sk_test_)");
  } else if (/^(sk|rk)_test_/.test(stripeKey)) {
    record("ok", "STRIPE_SECRET_KEY", `test-mode key (${mask(stripeKey)})`);
  } else {
    record("warn", "STRIPE_SECRET_KEY", "unrecognized key format");
  }
} else {
  record(wantBilling ? "fail" : "info", "STRIPE_SECRET_KEY", wantBilling ? "missing" : "unset — payments disabled");
}
if (stripeWebhook) {
  record(
    stripeWebhook.startsWith("whsec_") ? "ok" : "warn",
    "STRIPE_WEBHOOK_SECRET",
    stripeWebhook.startsWith("whsec_") ? `set (${mask(stripeWebhook)})` : "set but does not start with whsec_"
  );
} else if (stripeKey || wantBilling) {
  record("warn", "STRIPE_WEBHOOK_SECRET", "missing — signed webhooks will be rejected");
}

// ---------------------------------------------------------------- report
const fails = checks.filter((c) => c.level === "fail");
const warns = checks.filter((c) => c.level === "warn");
const failed = fails.length > 0 || (strict && warns.length > 0);

if (wantJson) {
  console.log(
    JSON.stringify(
      {
        ok: !failed,
        cloudRequired,
        cloudEnabled,
        loadedFiles,
        checks,
        summary: {
          ok: checks.filter((c) => c.level === "ok").length,
          warn: warns.length,
          fail: fails.length,
        },
      },
      null,
      2
    )
  );
} else {
  console.log("ClipFlow environment preflight (read-only)");
  console.log(`  loaded: ${loadedFiles.length ? loadedFiles.join(", ") : "process environment only"}`);
  console.log(`  expected mode: ${cloudRequired ? "cloud" : "local disk"}`);
  console.log("");
  const label = { ok: "[ok]  ", warn: "[warn]", fail: "[FAIL]", info: "[info]" };
  for (const c of checks) {
    console.log(`  ${label[c.level]} ${c.name.padEnd(24)} ${c.detail}`);
  }
  console.log("");
  console.log(
    `${checks.length} checks: ${checks.filter((c) => c.level === "ok").length} ok, ${warns.length} warn, ${fails.length} fail`
  );
  if (failed) {
    console.log("RESULT: FAIL");
    for (const f of fails) console.log(`  - ${f.name}: ${f.detail}`);
  } else {
    console.log("RESULT: PASS");
  }
}

process.exit(failed ? 1 : 0);
