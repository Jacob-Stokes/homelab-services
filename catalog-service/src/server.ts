import { serve } from "@hono/node-server";
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { fetchBeszelState, BeszelState } from "./sources/beszel.js";
import { readTunnelRoutes, readTunnelId } from "./sources/tunnel.js";
import { fetchAccessApps } from "./sources/access.js";
import { readCatalogHints } from "./sources/catalogs.js";
import { readGlossary, readHosts } from "./sources/glossary.js";
import { buildReachIndex } from "./sources/reach.js";
import { readMap, MapFile } from "./sources/mapdata.js";
import { readJobs } from "./sources/jobs.js";
import { missingIcons } from "./sources/icons.js";
import { fetchGatewayTools, gatewayConfigured, toolKind, toolTokens, type GatewayBackend, type GatewayInventory, type GatewayTool } from "./sources/gateway.js";
import type { ServiceCatalogFile } from "./sources/catalogs.js";
import { buildCatalog, ServiceRecord } from "./join.js";
import { listKeys, createKey, revokeKey, validate } from "./keys.js";

const app = new Hono();

const PORT = parseInt(process.env.PORT || "3000", 10);
const PUBLIC_DIR = process.env.PUBLIC_DIR || "./public";
const CACHE_TTL_MS = parseInt(process.env.CACHE_TTL_MS || "60000", 10);
// Email(s) trusted to manage keys via the dashboard. Comma-separated.
// Requests with the proxy secret header also count (see ADMIN_PROXY_SECRET).
// Cloudflare Access stamps the header `Cf-Access-Authenticated-User-Email`
// on every authenticated request — we trust it because cloudflared is the
// only path into this container.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "hello@jacobstokes.com")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// Shared secret a reverse proxy in front of this service sets on every request
// it forwards (e.g. Caddy `header_up X-Catalog-Admin {env.CATALOG_ADMIN_SECRET}`).
// Requests carrying it count as the admin browser. Unset = feature off.
const ADMIN_PROXY_SECRET = process.env.CATALOG_ADMIN_SECRET || "";
// Trust Cloudflare Access's email header. Only safe when cloudflared is the
// only way in: any other caller that can reach this port could forge it.
// Default on, for compatibility; set TRUST_CF_ACCESS=false behind a proxy.
const TRUST_CF_ACCESS = (process.env.TRUST_CF_ACCESS ?? "true").toLowerCase() !== "false";

type ToolView = GatewayTool & { tokens: number; kind: "read" | "write" | "unstated" };
type BackendView = Omit<GatewayBackend, "tools"> & { service?: string; tokens: number; tools: ToolView[] };
interface ToolsView {
  configured: boolean;
  error?: string;
  generatedAt?: string;
  backends: BackendView[];
  totals: { backends: number; backendsOn: number; tools: number; advertised: number; tokens: number };
  problems: string[];
}

// Joins the gateway's backends to catalog services through each
// catalog.yml's `mcp:` line, and adds the rough token cost and read/write
// kind of every tool.
function buildToolsView(inv: GatewayInventory | null, hints: ServiceCatalogFile[], error?: string): ToolsView {
  const empty = { backends: 0, backendsOn: 0, tools: 0, advertised: 0, tokens: 0 };
  if (!gatewayConfigured()) return { configured: false, backends: [], totals: empty, problems: [] };
  if (!inv) return { configured: true, error: error ?? "gateway unavailable", backends: [], totals: empty, problems: [] };
  const problems: string[] = [];
  const names = new Set(inv.backends.map((b) => b.name));
  const owner = new Map<string, string>();
  for (const h of hints) {
    const list = h.mcp === undefined ? [] : Array.isArray(h.mcp) ? h.mcp : [h.mcp];
    for (const m of list) {
      if (!names.has(m)) { problems.push(`${h.service}/catalog.yml: mcp "${m}" is not a gateway backend`); continue; }
      if (owner.has(m)) { problems.push(`gateway backend "${m}" is claimed by both ${owner.get(m)} and ${h.service}`); continue; }
      owner.set(m, h.service);
    }
  }
  const backends: BackendView[] = inv.backends.map((b) => {
    const tools = b.tools.map((t) => ({ ...t, tokens: toolTokens(t), kind: toolKind(t) }));
    const service = owner.get(b.name);
    if (!service) problems.push(`gateway backend "${b.name}" is not linked to a service: add "mcp: ${b.name}" to its catalog.yml`);
    return { ...b, ...(service ? { service } : {}), tools, tokens: tools.reduce((n, t) => n + t.tokens, 0) };
  });
  const all = backends.flatMap((b) => b.tools);
  const offered = all.filter((t) => t.advertised);
  return {
    configured: true,
    generatedAt: inv.generatedAt,
    backends,
    totals: {
      backends: backends.length,
      backendsOn: backends.filter((b) => b.enabled).length,
      tools: all.length,
      advertised: offered.length,
      tokens: offered.reduce((n, t) => n + t.tokens, 0),
    },
    problems,
  };
}

interface CatalogCache {
  tools: ToolsView;
  beszel: BeszelState;
  services: ServiceRecord[];
  infra: ReturnType<typeof buildCatalog>["infra"];
  map: MapFile;
  problems: string[];
  builtAt: number;
  error?: string;
}
let cache: CatalogCache | undefined;
let building: Promise<CatalogCache> | undefined;

// Answers from the last build straight away. Once that is older than
// CACHE_TTL_MS the next request starts a rebuild in the background (one at
// a time) and still gets the old copy, so no page waits on Beszel and the
// gateway (about 2 s). Only the very first request after start waits.
async function rebuild(): Promise<CatalogCache> {
  if (cache && Date.now() - cache.builtAt < CACHE_TTL_MS) return cache;
  building ??= buildFresh().finally(() => { building = undefined; });
  return cache ?? building;
}

async function buildFresh(): Promise<CatalogCache> {
  try {
    let toolsError: string | undefined;
    let beszelError: string | undefined;
    const [fetched, accessApps, gateway] = await Promise.all([
      fetchBeszelState().catch((e) => {
        console.error("beszel failed:", e.message);
        beszelError = e.message;
        return { systems: [], containers: [] };
      }),
      fetchAccessApps().catch((e) => {
        console.error("access failed:", e.message);
        return [];
      }),
      gatewayConfigured()
        ? fetchGatewayTools().catch((e) => {
            console.error("gateway tools failed:", e.message);
            toolsError = e.message;
            return null;
          })
        : Promise.resolve(null),
    ]);
    // keep the last good Beszel data through a Beszel restart
    const beszel: BeszelState = !beszelError || !cache?.beszel.systems.length
      ? { ...fetched, error: beszelError }
      : { ...cache.beszel, error: beszelError };
    const tunnel = readTunnelRoutes();
    const map = readMap();
    const scanned = readCatalogHints();
    const names = new Set(scanned.map((h) => h.service));
    const hints = [...scanned, ...map.extras.filter((e) => !names.has(e.service))];
    const { services, infra, problems } = buildCatalog(
      hints, beszel, tunnel, accessApps, buildReachIndex(tunnel), map,
    );
    // keep the last good tool list through a gateway restart
    const tools = gateway || !cache?.tools?.backends.length
      ? buildToolsView(gateway, hints, toolsError)
      : { ...cache.tools, error: toolsError };
    const noIcon = await missingIcons(services.flatMap((s) => (s.icon_url ? [s.icon_url] : [])));
    for (const s of services) if (s.icon_url && noIcon.has(s.icon_url)) delete s.icon_url;
    cache = { services, infra, map, problems: [...problems, ...tools.problems], tools, beszel, builtAt: Date.now() };
    return cache;
  } catch (e: any) {
    return (cache = {
      services: cache?.services ?? [],
      infra: cache?.infra ?? { cloudflared_routes: [], hosts: [], access_apps: [] },
      map: cache?.map ?? { auto: {}, services: {}, extras: [], links: [], flows: [], jobs: {} },
      problems: cache?.problems ?? [],
      tools: cache?.tools ?? buildToolsView(null, [], e.message),
      beszel: cache?.beszel ?? { systems: [], containers: [], error: e.message },
      builtAt: Date.now(),
      error: e.message,
    });
  }
}

// ── Auth ──────────────────────────────────────────────────────────
// /api/health is open. Everything else under /api accepts EITHER
//   - a CF Access browser session (header stamped by Cloudflare Access), OR
//   - a valid X-API-Key (programmatic caller).
// /api/keys/* additionally requires CF Access (admin email) — a leaked
// X-API-Key can read but cannot mint or revoke keys.

function browserEmail(c: any): string | undefined {
  const email = (
    c.req.header("cf-access-authenticated-user-email") ||
    c.req.header("Cf-Access-Authenticated-User-Email") ||
    ""
  ).toLowerCase();
  return email || undefined;
}

function timingSafeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function isAdminBrowser(c: any): boolean {
  if (ADMIN_PROXY_SECRET) {
    const presented = c.req.header("x-catalog-admin") || "";
    if (presented && timingSafeEqual(presented, ADMIN_PROXY_SECRET)) return true;
  }
  if (!TRUST_CF_ACCESS) return false;
  const e = browserEmail(c);
  return !!e && ADMIN_EMAILS.includes(e);
}

app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/health") return next();

  // Key management: admin browser only.
  if (c.req.path.startsWith("/api/keys")) {
    if (!isAdminBrowser(c)) {
      return c.json({ error: "key management requires admin browser session" }, 401);
    }
    return next();
  }

  // Other /api/*: admin browser OR valid X-API-Key.
  if (isAdminBrowser(c)) return next();
  const presented = c.req.header("x-api-key") || c.req.query("apiKey") || "";
  const result = validate(presented);
  if (!result.ok) return c.json({ error: "Invalid or missing API key" }, 401);
  await next();
});

// ── Read endpoints ─────────────────────────────────────────────────

app.get("/api/health", (c) => c.json({ status: "ok", service: "catalog" }));

app.get("/api/services", async (c) => {
  const { services, builtAt, error } = await rebuild();
  const host = c.req.query("host");
  const category = c.req.query("category");
  const includeInternal = c.req.query("internal") === "true";
  let list = services;
  if (!includeInternal) list = list.filter((s) => !s.internal);
  if (host) list = list.filter((s) => s.host === host);
  if (category) list = list.filter((s) => s.category === category);
  return c.json({
    count: list.length,
    builtAt: new Date(builtAt).toISOString(),
    error,
    services: list,
  });
});

app.get("/api/services/:name", async (c) => {
  const { services } = await rebuild();
  const s = services.find((x) => x.name === c.req.param("name"));
  if (!s) return c.json({ error: "not found" }, 404);
  return c.json(s);
});

app.get("/api/by-url/:hostname", async (c) => {
  const { services } = await rebuild();
  const hostname = c.req.param("hostname");
  const s = services.find((x) => x.hostnames.includes(hostname));
  if (!s) return c.json({ error: "no service at that hostname" }, 404);
  return c.json(s);
});

app.get("/api/infrastructure", async (c) => {
  const { infra, builtAt } = await rebuild();
  // Merge host descriptions + static infra IDs from hosts.yml into each host
  // record. tunnel_uuid for "resolution" is read live from cloudflared's own
  // config (mounted into this container) instead of hosts.yml, since that's
  // the actual source of truth and can't drift; other hosts fall back to the
  // static hosts.yml value since their config.yml isn't reachable from here.
  const hostsHints = readHosts().hosts ?? {};
  const localTunnelId = readTunnelId();
  const hosts = infra.hosts.map((h) => ({
    ...h,
    description: hostsHints[h.name]?.description,
    tunnel_uuid: h.name === "resolution" ? localTunnelId : hostsHints[h.name]?.tunnel_uuid,
    cloudflare_zone_id: hostsHints[h.name]?.cloudflare_zone_id,
  }));
  return c.json({ builtAt: new Date(builtAt).toISOString(), ...infra, hosts });
});

// Map view: servers, the ways in, flows, and anything in map.yml that did
// not match a service. Per-service links are on each service record
// (needs / used_by), so this stays small.
app.get("/api/map", async (c) => {
  const { services, infra, map, problems, builtAt } = await rebuild();
  const hostsHints = readHosts().hosts ?? {};
  const live = new Map(infra.hosts.map((h) => [h.name, h]));
  const order = [...Object.keys(hostsHints), ...infra.hosts.map((h) => h.name)];
  const servers = [...new Set(order)].map((name) => ({
    name,
    summary: hostsHints[name]?.summary,
    location: hostsHints[name]?.location,
    platform: hostsHints[name]?.platform,
    description: hostsHints[name]?.description,
    status: live.get(name)?.status ?? "unknown",
    uptimeSeconds: live.get(name)?.uptimeSeconds,
    cpuPct: live.get(name)?.cpuPct,
    memPct: live.get(name)?.memPct,
    diskPct: live.get(name)?.diskPct,
    containerCount: live.get(name)?.containerCount,
  }));
  const flowIds = map.flows.flatMap((f) => f.steps.flatMap((s) => s.ids));
  const known = new Set(services.map((s) => s.name));
  const unknownFlowIds = [...new Set(flowIds.filter((id) => !known.has(id)))];
  return c.json({
    builtAt: new Date(builtAt).toISOString(),
    servers,
    flows: map.flows,
    // group headings in the order map.yml first uses them
    groups: [...new Set([
      ...Object.values(map.services).map((f) => f.group),
      ...map.extras.map((e) => e.group),
    ].filter((g): g is string => !!g))],
    hidden: Object.entries(map.services).filter(([, f]) => f.hide).map(([n]) => n),
    problems: [...problems, ...unknownFlowIds.map((id) => `unknown service in flow: ${id}`)],
  });
});

// Tools: every MCP gateway backend with its tools (descriptions, inputs,
// read/write kind, rough token cost) and the catalog service it belongs to.
// ?service=<name> keeps that service's backends.
app.get("/api/tools", async (c) => {
  const { tools, builtAt } = await rebuild();
  const svc = c.req.query("service");
  const backends = svc ? tools.backends.filter((b) => b.service === svc) : tools.backends;
  return c.json({ builtAt: new Date(builtAt).toISOString(), ...tools, backends });
});

// Jobs: what runs on each host outside the compose services (cron, systemd
// timers and services, Windmill schedules, backup plans). ?service=<name>
// keeps the ones that belong to that service.
app.get("/api/jobs", async (c) => {
  const { services, map } = await rebuild();
  const r = readJobs(map.jobs, new Set(services.map((s) => s.name)));
  const svc = c.req.query("service");
  const jobs = svc ? r.jobs.filter((j) => j.services.includes(svc)) : r.jobs;
  return c.json({ count: jobs.length, hosts: r.hosts, problems: r.problems, jobs });
});

// Containers: every running container Beszel reports, grouped by server,
// with its current CPU and memory and the catalog service it belongs to.
// ?host=<name> keeps one server.
app.get("/api/containers", async (c) => {
  const { services, beszel, builtAt } = await rebuild();
  const owner = new Map<string, string>();
  for (const s of services) for (const n of s.containers ?? []) owner.set(`${s.host}/${n}`, s.name);
  const only = c.req.query("host");
  const hosts = beszel.systems
    .filter((h) => !only || h.name === only)
    .map((h) => {
      const containers = beszel.containers
        .filter((x) => x.systemId === h.id)
        .map((x) => ({
          name: x.name,
          service: owner.get(`${h.name}/${x.name}`) ?? null,
          cpuPct: x.cpu,
          memMB: x.memMB,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        name: h.name,
        status: h.status,
        cpuPct: h.cpuPct,
        memPct: h.memPct,
        diskPct: h.diskPct,
        count: containers.length,
        memMB: Math.round(containers.reduce((t, x) => t + (x.memMB || 0), 0)),
        containers,
      };
    });
  return c.json({ builtAt: new Date(builtAt).toISOString(), error: beszel.error, hosts });
});

// Glossary: the "where does X live" routing map. Agents should hit this
// BEFORE picking a service to query for a user question.
app.get("/api/glossary", async (_c) => {
  const glossary = readGlossary();
  const hostsHints = readHosts().hosts ?? {};
  return _c.json({
    routing: glossary.routing ?? {},
    hosts: hostsHints,
  });
});

// ── Key management (admin browser only) ────────────────────────────

app.get("/api/keys", (c) => c.json({ keys: listKeys() }));

app.post("/api/keys", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const name = (body?.name ?? "").toString().trim();
  if (!name) return c.json({ error: "name is required" }, 400);
  const result = createKey(name);
  return c.json({
    id: result.id,
    name: result.name,
    key: result.key,
    note: "This is the only time the key is shown. Store it now.",
  }, 201);
});

app.delete("/api/keys/:id", (c) => {
  const ok = revokeKey(c.req.param("id"));
  if (!ok) return c.json({ error: "key not found" }, 404);
  return c.json({ revoked: true });
});

// ── Dashboard ──────────────────────────────────────────────────────

// Icons from this address instead of the public icons host: the page
// gets them over the tailnet from the icon server next door (about 1 ms,
// against 1.5 s through Cloudflare), and the browser keeps them a week.
// Records keep the public URL for other readers; the page rewrites it.
const ICONS_CHECK_URL = (process.env.ICONS_CHECK_URL || "").replace(/\/$/, "");
const iconStore = new Map<string, { body: ArrayBuffer; type: string }>();
app.get("/icons/:file", async (c) => {
  const file = c.req.param("file");
  if (!ICONS_CHECK_URL || !/^[a-z0-9][a-z0-9._-]*\.(svg|png|webp)$/i.test(file)) return c.notFound();
  let hit = iconStore.get(file);
  if (!hit) {
    try {
      const r = await fetch(`${ICONS_CHECK_URL}/${file}`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return c.notFound();
      hit = { body: await r.arrayBuffer(), type: r.headers.get("content-type") || "image/svg+xml" };
      if (iconStore.size < 500) iconStore.set(file, hit);
    } catch {
      return c.text("icon server unavailable", 502);
    }
  }
  return c.body(hit.body, 200, {
    "Content-Type": hit.type,
    "Cache-Control": "public, max-age=604800",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
});

for (const file of ["web.css", "web.js"]) {
  app.get("/" + file, (c) => {
    c.header("Content-Type", file.endsWith(".css") ? "text/css" : "text/javascript");
    return c.body(fs.readFileSync(path.join(PUBLIC_DIR, file)));
  });
}

app.get("/", (c) => {
  const indexPath = path.join(PUBLIC_DIR, "index.html");
  if (!fs.existsSync(indexPath)) {
    return c.html("<h1>catalog</h1><p>public/index.html not found</p>");
  }
  return c.html(fs.readFileSync(indexPath, "utf-8"));
});

console.log(`catalog listening on :${PORT}, cache TTL ${CACHE_TTL_MS}ms, admin emails: ${ADMIN_EMAILS.join(", ")}`);
rebuild(); // warm the cache so the first visitor doesn't wait
serve({ fetch: app.fetch, port: PORT });
