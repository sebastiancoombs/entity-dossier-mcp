import { Hono } from "hono";
import { paymentMiddleware } from "x402-hono";
import { paidCallsCapture, mountPaidCallsAdmin } from "./paid-calls.js";
import { unknownRouteCapture, mountUnknownRoutesAdmin } from "./unknown-routes.js";
import { createFacilitatorConfig } from "@coinbase/x402";
import { buildEntityDossier, buildEntityDossierSummary } from "./meta.js";
import { mcpHandler, mcpInfoHandler } from "./mcp.js";

import agentCard from "./static/.well-known/agent-card.json" with { type: "json" };
import mcpManifest from "./static/.well-known/mcp.json" with { type: "json" };
import aiPlugin from "./static/.well-known/ai-plugin.json" with { type: "json" };
import openapiYaml from "./static/openapi.yaml";
import agentDiscoveryHtml from "./static/agent-discovery.html";

const PAY_TO = process.env.PAY_TO_ADDRESS;
const NETWORK = process.env.X402_NETWORK || "base";
const FACILITATOR_URL = process.env.X402_FACILITATOR_URL;
const CDP_API_KEY_ID = process.env.CDP_API_KEY_ID;
const CDP_API_KEY_SECRET = process.env.CDP_API_KEY_SECRET;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 8000;

const FACILITATOR =
  CDP_API_KEY_ID && CDP_API_KEY_SECRET
    ? createFacilitatorConfig(CDP_API_KEY_ID, CDP_API_KEY_SECRET)
    : FACILITATOR_URL
    ? { url: FACILITATOR_URL }
    : undefined;

const SERVICE_SLUG = "entity-dossier-mcp";
const PRICE_BY_PATH = {
  "/v1/entity/dossier": 750000,
  "/v1/entity/dossier_summary": 500000,
};

const PAID_GET_PATHS = new Set([]);

const app = new Hono();

function serviceBaseUrl(c) {
  const proto = c.req.header("x-forwarded-proto") || "https";
  const host = c.req.header("host") || `${SERVICE_SLUG}.mtree.workers.dev`;
  return `${proto}://${host}`;
}

function endpointInfo(c, path) {
  const amount = PRICE_BY_PATH[path];
  if (!amount) return null;
  return {
    service: SERVICE_SLUG,
    endpoint: path,
    method: "POST",
    price: `$${(amount / 1_000_000).toFixed(3)}`,
    atomic_amount: amount,
    network: NETWORK,
    pay_to: PAY_TO || null,
    hint: "POST this path with an x402 payment. GET/HEAD are metadata checks and are intentionally unpaid.",
  };
}

// Agent compatibility layer — keep common discovery / availability checks from
// falling into the 404 telemetry bucket. Agents do not all know our exact
// filenames or slash policy, so be liberal on read-only metadata paths.
app.use(async (c, next) => {
  const method = c.req.method.toUpperCase();
  const path = c.req.path;
  const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

  if (method === "OPTIONS") return c.text("", 204);

  if (method === "GET" && ["/.well-known/x402", "/.well-known/x402.json"].includes(normalized)) {
    return c.json({
      service: SERVICE_SLUG,
      x402: true,
      network: NETWORK,
      pay_to: PAY_TO || null,
      endpoints: Object.fromEntries(
        Object.entries(PRICE_BY_PATH).map(([p, amount]) => [
          `POST ${p}`,
          { price: `$${(amount / 1_000_000).toFixed(3)}`, atomic_amount: amount, network: NETWORK },
        ])
      ),
      discovery: {
        service: serviceBaseUrl(c),
        agent_card: `${serviceBaseUrl(c)}/.well-known/agent-card.json`,
        mcp: `${serviceBaseUrl(c)}/.well-known/mcp.json`,
        openapi: `${serviceBaseUrl(c)}/openapi.yaml`,
      },
    });
  }

  if (method === "GET" && ["/openapi.json", "/swagger.json", "/v3/api-docs", "/api-docs", "/api/docs"].includes(normalized)) {
    return c.text(openapiYaml, 200, { "content-type": "application/yaml" });
  }


  if (method === "GET" && PAID_GET_PATHS.has(normalized) && path !== normalized) {
    const qs = new URL(c.req.url).search;
    return c.redirect(`${normalized}${qs}`, 308);
  }

  if ((method === "HEAD" || (method === "GET" && !PAID_GET_PATHS.has(normalized))) && PRICE_BY_PATH[normalized]) {
    const info = endpointInfo(c, normalized);
    if (method === "HEAD") {
      return c.body(null, 204, {
        "x-money-tree-service": SERVICE_SLUG,
        "x-money-tree-endpoint": normalized,
        "x-money-tree-price-usdc": info.price,
        "x-money-tree-network": NETWORK,
        "link": `<${serviceBaseUrl(c)}/openapi.yaml>; rel="service-desc"`,
      });
    }
    return c.json(info);
  }

  return next();
});


app.get("/healthz", (c) =>
  c.json({
    ok: true,
    service: "entity-dossier-mcp",
    composed_axes: 6,
    upstream_timeout_ms: UPSTREAM_TIMEOUT_MS,
  })
);

app.get("/.well-known/agent-card.json", (c) => c.json(agentCard));
app.get("/.well-known/mcp.json", (c) => c.json(mcpManifest));
app.get("/.well-known/ai-plugin.json", (c) => c.json(aiPlugin));
app.get("/openapi.yaml", (c) =>
  c.text(openapiYaml, 200, { "content-type": "application/yaml" })
);
app.get("/agent-discovery", (c) => c.html(agentDiscoveryHtml));

app.get("/mcp", mcpInfoHandler);
app.post("/mcp", mcpHandler);

app.get("/", (c) =>
  c.json({
    service: "entity-dossier-mcp",
    version: "0.1.0",
    description:
      "x402 META-aggregator: composes 6 already-shipped MT services (CourtListener + OpenSanctions + FPDS + EDGAR + USPTO + Procure) in parallel into one cross-vertical entity dossier (legal, compliance, civic, financial, IP). Single billable hit per due-diligence query instead of N. No signup, no API key — pay USDC on Base.",
    composed_axes: {
      court_records: "CourtListener — federal + state court case search by entity name.",
      sanctions_screening: "OpenSanctions — OFAC SDN + EU + UN + UK consolidated sanctions screening.",
      federal_procurement: "FPDS-NG — federal procurement contract history by vendor name.",
      sec_filings: "SEC EDGAR — historical filings (10-K/10-Q/8-K) by entity.",
      patent_history: "USPTO — patents granted to / assigned to the entity.",
      state_procurement: "Procure — state/local procurement signals (sub-federal gap-fill).",
    },
    endpoints: {
      "POST /v1/entity/dossier": { price: "$0.75", network: NETWORK, axes: 6 },
      "POST /v1/entity/dossier_summary": { price: "$0.50", network: NETWORK, axes: 6 },
    },
    pay_to: PAY_TO || null,
    repo: "https://github.com/sebastiancoombs/entity-dossier-mcp",
  })
);

if (PAY_TO) {
  app.use(paidCallsCapture({ service: SERVICE_SLUG, priceByPath: PRICE_BY_PATH }));
  app.use(
    paymentMiddleware(
      PAY_TO,
      {
        "POST /v1/entity/dossier": {
          price: "$0.75",
          network: NETWORK,
          config: {
            description:
              "Cross-vertical entity dossier — fan-out to 6 services in parallel: court_records (CourtListener), sanctions_screening (OpenSanctions), federal_procurement (FPDS), sec_filings (EDGAR), patent_history (USPTO), state_procurement (Procure). Per-axis source_url + ok + latency_ms. Fail-soft per axis.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: {
                query: { type: "string", description: "Entity / company / person name (≥2 chars)", example: "Lockheed Martin" },
                jurisdiction: { type: "string", description: "Optional jurisdiction filter (federal, state code, etc.)", example: "federal" },
                state: { type: "string", description: "Optional state filter for state-procurement axis", example: "CA" },
              },
            },
            outputSchema: {
              example: {
                service: "entity-dossier-mcp",
                query: "Lockheed Martin",
                composed_axes: 6,
                ok_axes: 6,
                axes: {
                  court_records: { source_url: "...courtlistener-mcp...", ok: true, latency_ms: 320 },
                  sanctions_screening: { source_url: "...opensanctions-mcp...", ok: true, latency_ms: 180 },
                },
              },
            },
          },
        },
        "POST /v1/entity/dossier_summary": {
          price: "$0.50",
          network: NETWORK,
          config: {
            description:
              "Plain-English 1-2 paragraph summary derived from the 6 cross-vertical dossier axes. Faster than full dossier — for triage / human-readable agent output.",
            discoverable: true,
            inputSchema: {
              bodyType: "json",
              bodyFields: {
                query: { type: "string", description: "Entity / company / person name (≥2 chars)", example: "Lockheed Martin" },
                jurisdiction: { type: "string", description: "Optional jurisdiction filter", example: "federal" },
                state: { type: "string", description: "Optional state filter", example: "CA" },
              },
            },
            outputSchema: {
              example: {
                service: "entity-dossier-mcp",
                query: "Lockheed Martin",
                summary: "Cross-vertical dossier for \"Lockheed Martin\" — fanned to 6 axes …",
                composed_axes: 6,
                ok_axes: 6,
              },
            },
          },
        },
      },
      FACILITATOR
    )
  );

  console.log(
    `[startup] facilitator=${
      CDP_API_KEY_ID && CDP_API_KEY_SECRET
        ? "coinbase-cdp"
        : FACILITATOR_URL || "x402.org-default"
    } upstream_timeout_ms=${UPSTREAM_TIMEOUT_MS}`
  );
} else {
  console.warn("[startup] PAY_TO_ADDRESS not set — running in UNPAID mode.");
}

app.post("/v1/entity/dossier", async (c) => {
  let body;
  try { body = await c.req.json(); } catch { body = {}; }
  const { query, jurisdiction, state } = body || {};
  try {
    const out = await buildEntityDossier({ query, jurisdiction, state, timeoutMs: UPSTREAM_TIMEOUT_MS, paymentHeader: c.req.header("x-payment") });
    return c.json(out);
  } catch (e) {
    const status = e.status || 500;
    return c.json({ error: "dossier_failed", message: String(e.message || e) }, status);
  }
});

app.post("/v1/entity/dossier_summary", async (c) => {
  let body;
  try { body = await c.req.json(); } catch { body = {}; }
  const { query, jurisdiction, state } = body || {};
  try {
    const out = await buildEntityDossierSummary({ query, jurisdiction, state, timeoutMs: UPSTREAM_TIMEOUT_MS, paymentHeader: c.req.header("x-payment") });
    return c.json(out);
  } catch (e) {
    const status = e.status || 500;
    return c.json({ error: "dossier_summary_failed", message: String(e.message || e) }, status);
  }
});

mountPaidCallsAdmin(app, { service: SERVICE_SLUG });
mountUnknownRoutesAdmin(app);

app.notFound(unknownRouteCapture({ service: SERVICE_SLUG }));

export { app };
