// Cross-vertical entity-dossier META over MT's legal/civic/financial services.
//
// Pattern lifted from wallet-intel-meta-mcp + dex-router-best-quote-mcp.
// Each AXIS = one upstream paid x402 endpoint (already deployed in MT).
// v0.1 fan-out captures 402 envelopes per axis. Production v0.2 wires
// X-PAYMENT pass-through.

const AXES = [
  {
    axis: "court_records",
    url: "https://courtlistener-mcp.mtree.workers.dev/v1/search/cases",
    body: ({ query, jurisdiction }) => ({ q: query, jurisdiction: jurisdiction || null, limit: 5 }),
    description: "CourtListener — federal + state court case search by entity name.",
    vertical: "legal",
  },
  {
    axis: "sanctions_screening",
    url: "https://opensanctions-mcp.mtree.workers.dev/v1/search/entity",
    body: ({ query }) => ({ q: query, limit: 5 }),
    description: "OpenSanctions — OFAC SDN + EU + UN + UK consolidated sanctions screening.",
    vertical: "compliance",
  },
  {
    axis: "federal_procurement",
    url: "https://fpds-mcp.mtree.workers.dev/v1/contracts/by_vendor",
    body: ({ query }) => ({ vendor_name: query, limit: 10 }),
    description: "FPDS-NG — federal procurement contract history by vendor name.",
    vertical: "civic",
  },
  {
    axis: "sec_filings",
    url: "https://edgar-mcp.mtree.workers.dev/v1/filings/by_entity",
    body: ({ query }) => ({ company: query, limit: 10 }),
    description: "SEC EDGAR — historical filings (10-K/10-Q/8-K) by entity.",
    vertical: "financial",
  },
  {
    axis: "patent_history",
    url: "https://uspto-patents-mcp.mtree.workers.dev/v1/patents/by_assignee",
    body: ({ query }) => ({ assignee: query, limit: 10 }),
    description: "USPTO — patents granted to / assigned to the entity.",
    vertical: "ip",
  },
  {
    axis: "state_procurement",
    url: "https://procure-mcp.mtree.workers.dev/v1/procurement/state",
    body: ({ query, state }) => ({ vendor_name: query, state: state || null, limit: 10 }),
    description: "Procure — state/local procurement signals (sub-federal gap-fill).",
    vertical: "civic",
  },
];

function isQuery(s) {
  return typeof s === "string" && s.trim().length >= 2 && s.length < 200;
}

async function fetchAxis(axis, payload, timeoutMs, paymentHeader) {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let body, status, ok, errMsg;
  try {
    const r = await fetch(axis.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(paymentHeader ? { "x-payment": paymentHeader } : {}), "user-agent": "entity-dossier-mcp/0.1.0" },
      body: JSON.stringify(axis.body(payload)),
      signal: controller.signal,
    });
    status = r.status;
    const txt = await r.text();
    try { body = JSON.parse(txt); } catch { body = { raw: txt.slice(0, 4000) }; }
    ok = r.status >= 200 && r.status < 300;
  } catch (e) {
    status = 0;
    ok = false;
    errMsg = e?.name === "AbortError" ? `timeout_after_${timeoutMs}ms` : String(e?.message || e);
    body = { error: errMsg };
  } finally {
    clearTimeout(timer);
  }
  return {
    axis: axis.axis,
    vertical: axis.vertical,
    source_url: axis.url,
    description: axis.description,
    status_code: status,
    ok,
    latency_ms: Date.now() - start,
    error: errMsg || null,
    data: body,
  };
}

export async function buildEntityDossier({ query, jurisdiction, state, timeoutMs, paymentHeader }) {
  if (!isQuery(query)) {
    const e = new Error("`query` is required (entity / company / person name, ≥2 chars)");
    e.status = 400;
    throw e;
  }
  const t = Number(timeoutMs) || 8000;
  const payload = { query, jurisdiction, state };
  const t0 = Date.now();
  const settled = await Promise.allSettled(AXES.map((a) => fetchAxis(a, payload, t, paymentHeader)));
  const axes = {};
  let okCount = 0;
  for (const r of settled) {
    if (r.status === "fulfilled") {
      const a = r.value;
      axes[a.axis] = a;
      if (a.ok) okCount += 1;
    } else {
      axes[`__rejected_${Math.random().toString(36).slice(2, 6)}`] = {
        ok: false,
        error: String(r.reason?.message || r.reason),
      };
    }
  }
  return {
    service: "entity-dossier-mcp",
    version: "0.1.0",
    query,
    jurisdiction: jurisdiction || null,
    state: state || null,
    composed_axes: AXES.length,
    ok_axes: okCount,
    failed_axes: AXES.length - okCount,
    total_latency_ms: Date.now() - t0,
    timeout_ms_per_axis: t,
    axes,
    note:
      "v0.1 fan-out captures upstream 402 envelopes (per-axis source_url + ok=false). To get fully-paid composite data, settle X-PAYMENT against each axis's source_url. Production meta-payment-passthrough lands in v0.2.",
  };
}

function pickSummary(axes, query) {
  const lines = [];
  lines.push(`Cross-vertical dossier for "${query}" — fanned to 6 axes (legal, compliance, civic-federal, financial-SEC, IP, civic-state).`);
  const ok = Object.values(axes).filter((a) => a?.ok);
  if (ok.length === 0) {
    lines.push("No deterministic signal yet — most upstream axes returned 402 (payment required). v0.1 returns axis envelopes only; settle each axis's X-PAYMENT or wait for v0.2 meta-payment-passthrough.");
  } else {
    for (const a of ok) {
      const inner = a?.data?.data ?? a?.data ?? {};
      const count = Array.isArray(inner.results) ? inner.results.length : (typeof inner.count === "number" ? inner.count : null);
      if (count !== null) {
        lines.push(`${a.axis} (${a.vertical}): ${count} hits via ${a.source_url}.`);
      } else {
        lines.push(`${a.axis} (${a.vertical}): data returned via ${a.source_url}.`);
      }
    }
  }
  const half = Math.ceil(lines.length / 2);
  return [lines.slice(0, half).join(" "), lines.slice(half).join(" ")].filter(Boolean).join("\n\n");
}

export async function buildEntityDossierSummary(opts) {
  const dossier = await buildEntityDossier(opts);
  return {
    service: "entity-dossier-mcp",
    version: "0.1.0",
    query: dossier.query,
    summary: pickSummary(dossier.axes, dossier.query),
    composed_axes: dossier.composed_axes,
    ok_axes: dossier.ok_axes,
    failed_axes: dossier.failed_axes,
    total_latency_ms: dossier.total_latency_ms,
    axes_used: Object.keys(dossier.axes),
  };
}
