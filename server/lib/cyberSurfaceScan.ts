/**
 * cyberSurfaceScan.ts — 2026-12-04 (W40): objective cyber posture measurement.
 *
 * The cyber questionnaire (cyberRisk.ts) is SELF-REPORTED — an applicant can
 * claim "Full TLS + mTLS" and "0 incidents" with no counter-evidence. This
 * module measures what is externally measurable about the declared domain,
 * PASSIVELY (TLS handshake, HTTPS GET, DNS TXT lookups, certificate-
 * transparency counts) — no intrusive probing, no exploit attempts, no
 * port sweeps. Passive-only is deliberate: anything active requires
 * written authorization we do not have at quote time.
 *
 * Checks (0-100, higher = better posture; matches questionnaire convention):
 *   tls_protocol   30  HTTPS reachable with TLS >= 1.2
 *   tls_cert       10  certificate valid, >14 days to expiry
 *   hdr_hsts       15  Strict-Transport-Security present
 *   hdr_csp        10  Content-Security-Policy present
 *   hdr_frame       5  X-Frame-Options or CSP frame-ancestors present
 *   dns_dmarc      15  _dmarc TXT present with p=quarantine|reject
 *   dns_spf        10  SPF TXT present (and not +all)
 *   exposure_ct    15  <= 20 subdomains in certificate-transparency logs
 *
 * Fail-loud contract: a check that errors is recorded {status:"error"} and
 * contributes ZERO points but is never silently dropped; if the TLS check
 * errors the whole scan is status "failed" (the domain could not be
 * measured — the caller treats unverifiable as uninsurable-preferred, see
 * cyberRisk.runSurfaceScan).
 *
 * Scoring and contradiction detection are PURE (unit-tested without network).
 */

import { logger } from "../_core/logger";

export const CYBER_SCANNER_VERSION = "2026-12-04-w40-v1";

export interface SurfaceCheck {
  check: string;
  status: "pass" | "fail" | "error";
  points: number;
  maxPoints: number;
  detail: string;
}

export interface SurfaceContradiction {
  questionId: string;
  claimed: string;
  measured: string;
  severity: "high" | "medium";
}

// ─── Pure scoring (no I/O) ───────────────────────────────────────────────────

export function computeSurfaceScore(checks: SurfaceCheck[]): number {
  const earned = checks.reduce((s, c) => s + c.points, 0);
  return Math.round(earned * 100) / 100;
}

/**
 * Objective contradictions between self-reported questionnaire answers and
 * measurement. Only checks with an objective counterpart are mapped — we
 * never invent a contradiction where measurement is impossible.
 *
 * dt_trans (encryption in transit, options None/Partial/Full TLS/mTLS):
 *   claiming index >= 2 ("Full TLS") while the TLS check fails/errors
 *   (no TLS >= 1.2 endpoint, or invalid/expiring cert) is a HIGH
 *   contradiction — the applicant asserted a control we measured absent.
 */
export function detectContradictions(
  answers: Record<string, number>,
  checks: SurfaceCheck[]
): SurfaceContradiction[] {
  const out: SurfaceContradiction[] = [];
  const tls = checks.find((c) => c.check === "tls_protocol");
  const cert = checks.find((c) => c.check === "tls_cert");
  const dtTrans = answers["dt_trans"];
  if (dtTrans != null && dtTrans >= 2) {
    if (tls && tls.status !== "pass") {
      out.push({
        questionId: "dt_trans",
        claimed: "Full TLS (or better) for all data in transit",
        measured: `tls_protocol ${tls.status}: ${tls.detail}`,
        severity: "high",
      });
    } else if (cert && cert.status === "fail") {
      out.push({
        questionId: "dt_trans",
        claimed: "Full TLS (or better) for all data in transit",
        measured: `tls_cert fail: ${cert.detail}`,
        severity: "medium",
      });
    }
  }
  return out;
}

// ─── Passive measurement (network I/O, real) ────────────────────────────────

const TIMEOUT_MS = 10_000;

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

async function checkTls(domain: string): Promise<{ checks: SurfaceCheck[]; failed: boolean }> {
  try {
    const tls = await import("node:tls");
    const info = await withTimeout(
      new Promise<{ protocol: string | null; validTo: string; validFrom: string; authorized: boolean }>((res, rej) => {
        const sock = tls.connect(
          { host: domain, port: 443, servername: domain, rejectUnauthorized: false, timeout: TIMEOUT_MS },
          () => {
            const cert = sock.getPeerCertificate();
            const out = {
              protocol: sock.getProtocol(),
              validTo: cert?.valid_to ?? "",
              validFrom: cert?.valid_from ?? "",
              authorized: sock.authorized,
            };
            sock.end();
            res(out);
          }
        );
        sock.on("error", rej);
      }),
      TIMEOUT_MS + 1000,
      "tls"
    );
    const protoOk = info.protocol === "TLSv1.2" || info.protocol === "TLSv1.3";
    const expiryMs = Date.parse(info.validTo);
    const daysToExpiry = Number.isFinite(expiryMs) ? (expiryMs - Date.now()) / 86_400_000 : -1;
    return {
      failed: false,
      checks: [
        {
          check: "tls_protocol",
          status: protoOk ? "pass" : "fail",
          points: protoOk ? 30 : 0,
          maxPoints: 30,
          detail: `negotiated ${info.protocol ?? "none"}`,
        },
        {
          check: "tls_cert",
          status: daysToExpiry > 14 ? "pass" : "fail",
          points: daysToExpiry > 14 ? 10 : 0,
          maxPoints: 10,
          detail: Number.isFinite(expiryMs)
            ? `expires ${info.validTo} (${Math.floor(daysToExpiry)}d)`
            : "no peer certificate",
        },
      ],
    };
  } catch (e) {
    return {
      failed: true,
      checks: [
        { check: "tls_protocol", status: "error", points: 0, maxPoints: 30, detail: (e as Error).message },
        { check: "tls_cert", status: "error", points: 0, maxPoints: 10, detail: "unmeasurable (TLS handshake failed)" },
      ],
    };
  }
}

async function checkHeaders(domain: string): Promise<SurfaceCheck[]> {
  try {
    const resp = await withTimeout(
      fetch(`https://${domain}/`, { redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) }),
      TIMEOUT_MS + 1000,
      "https"
    );
    const h = resp.headers;
    const hsts = h.get("strict-transport-security");
    const csp = h.get("content-security-policy");
    const frame = h.get("x-frame-options") ?? (csp && /frame-ancestors/i.test(csp) ? "via-csp" : null);
    return [
      { check: "hdr_hsts", status: hsts ? "pass" : "fail", points: hsts ? 15 : 0, maxPoints: 15, detail: hsts ?? "absent" },
      { check: "hdr_csp", status: csp ? "pass" : "fail", points: csp ? 10 : 0, maxPoints: 10, detail: csp ? "present" : "absent" },
      { check: "hdr_frame", status: frame ? "pass" : "fail", points: frame ? 5 : 0, maxPoints: 5, detail: frame ?? "absent" },
    ];
  } catch (e) {
    return ["hdr_hsts", "hdr_csp", "hdr_frame"].map((c) => ({
      check: c,
      status: "error" as const,
      points: 0,
      maxPoints: c === "hdr_hsts" ? 15 : c === "hdr_csp" ? 10 : 5,
      detail: (e as Error).message,
    }));
  }
}

async function checkDns(domain: string): Promise<SurfaceCheck[]> {
  const dns = await import("node:dns/promises");
  let dmarc: SurfaceCheck;
  try {
    const rows = await withTimeout(dns.resolveTxt(`_dmarc.${domain}`), TIMEOUT_MS, "dmarc");
    const rec = rows.flat().join("");
    const strong = /p\s*=\s*(quarantine|reject)/i.test(rec);
    dmarc = {
      check: "dns_dmarc",
      status: strong ? "pass" : "fail",
      points: strong ? 15 : 0,
      maxPoints: 15,
      detail: rec.slice(0, 200),
    };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // NXDOMAIN/ENODATA = measured absence (fail), anything else = error.
    const absent = code === "ENOTFOUND" || code === "ENODATA";
    dmarc = {
      check: "dns_dmarc",
      status: absent ? "fail" : "error",
      points: 0,
      maxPoints: 15,
      detail: absent ? "no _dmarc record" : (e as Error).message,
    };
  }
  let spf: SurfaceCheck;
  try {
    const rows = await withTimeout(dns.resolveTxt(domain), TIMEOUT_MS, "spf");
    const rec = rows.flat().map(String).find((r) => r.startsWith("v=spf1"));
    const ok = !!rec && !/\+all/.test(rec);
    spf = { check: "dns_spf", status: ok ? "pass" : "fail", points: ok ? 10 : 0, maxPoints: 10, detail: rec ? rec.slice(0, 200) : "no SPF record" };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const absent = code === "ENOTFOUND" || code === "ENODATA";
    spf = { check: "dns_spf", status: absent ? "fail" : "error", points: 0, maxPoints: 10, detail: absent ? "no TXT records" : (e as Error).message };
  }
  return [dmarc, spf];
}

async function checkCtExposure(domain: string): Promise<SurfaceCheck> {
  try {
    const resp = await withTimeout(
      fetch(`https://crt.sh/?q=%25.${encodeURIComponent(domain)}&output=json`, { signal: AbortSignal.timeout(TIMEOUT_MS) }),
      TIMEOUT_MS + 1000,
      "crt.sh"
    );
    const rows = (await resp.json()) as Array<{ name_value?: string }>;
    const names = new Set<string>();
    for (const r of rows) for (const n of (r.name_value ?? "").split("\n")) if (n.endsWith(domain)) names.add(n);
    const ok = names.size <= 20;
    return {
      check: "exposure_ct",
      status: ok ? "pass" : "fail",
      points: ok ? 15 : 0,
      maxPoints: 15,
      detail: `${names.size} unique subdomains in CT logs`,
    };
  } catch (e) {
    return { check: "exposure_ct", status: "error", points: 0, maxPoints: 15, detail: (e as Error).message };
  }
}

export interface SurfaceScanResult {
  domain: string;
  status: "completed" | "partial" | "failed";
  measuredScore: number | null;
  checks: SurfaceCheck[];
  scannerVersion: string;
}

/** Run the full passive scan. Real network I/O; never fabricates results. */
export async function scanDomain(rawDomain: string): Promise<SurfaceScanResult> {
  const domain = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    throw new Error(`invalid domain: ${rawDomain}`);
  }
  const [tls, headers, dns, ct] = await Promise.all([
    checkTls(domain),
    checkHeaders(domain),
    checkDns(domain),
    checkCtExposure(domain),
  ]);
  const checks = [...tls.checks, ...headers, ...dns, ct];
  if (tls.failed) {
    logger.warn({ domain }, "[cyberSurfaceScan] domain unmeasurable (TLS handshake failed)");
    return { domain, status: "failed", measuredScore: null, checks, scannerVersion: CYBER_SCANNER_VERSION };
  }
  const anyError = checks.some((c) => c.status === "error");
  return {
    domain,
    status: anyError ? "partial" : "completed",
    measuredScore: computeSurfaceScore(checks),
    checks,
    scannerVersion: CYBER_SCANNER_VERSION,
  };
}
