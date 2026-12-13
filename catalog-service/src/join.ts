// Joins data from Beszel + cloudflared + CF Access + catalog.yml hints +
// compose-file static metadata into a unified service record.

import { BeszelState, BeszelContainer, BeszelSystem } from "./sources/beszel.js";
import { TunnelRoute } from "./sources/tunnel.js";
import { AccessAppSummary, matchAccess } from "./sources/access.js";
import { ServiceCatalogFile } from "./sources/catalogs.js";
import { readComposeForService, ContainerCompose, ComposeNetwork } from "./sources/compose.js";
import { ReachIndex, Reach } from "./sources/reach.js";
import { MapFile } from "./sources/mapdata.js";

const ICONS_BASE = process.env.ICONS_BASE_URL!;
const BESZEL_BASE = process.env.BESZEL_BASE_URL!;

export interface ContainerDetail {
  name: string;
  image?: string;
  ports?: string[];
  volumes?: string[];
  envFile?: string;
  hasHealthcheck?: boolean;
  dependsOn?: string[];
  restart?: string;
  networkMode?: string;
  networks?: string[];
  oneShot?: boolean;
  running: boolean;
}

export interface ServiceRecord {
  name: string;
  category?: string;
  type: "app" | "agent";         // always filled in; defaults to "app"
  description?: string;
  hostnames: string[];
  containers: string[];        // names Beszel actually sees (legacy / shorthand)
  missingContainers: string[];
  containerDetails: ContainerDetail[];
  host: string;
  status: "running" | "partial" | "stopped" | "unknown";
  ports: number[];
  access: Array<{
    hostname: string;
    policies: Array<{ name: string; decision: string; identities: string[] }>;
    gated: boolean;
  }>;
  infisical_secrets: string[];
  docs_url?: string;
  tags: string[];
  internal: boolean;
  paths: {
    docker_services: string;
  };
  links: {
    beszel?: string;
    obsidian?: string;
  };
  networks: string[];             // deduplicated list of docker networks this service connects to
  icon_url?: string;             // selfh.st/icons URL — undefined if explicitly suppressed
  // Agent-facing fields — tell a caller how to reach + authenticate to this service
  // without them hardcoding recipes per service.
  urls?: {
    internal?: string;           // container-local base, e.g. "http://grimmory:6060"
    public?: string;             // public base, e.g. "https://books.example.com"
    api_base_path?: string;      // append to either for the API root, e.g. "/api/v1"
  };
  auth?: {
    type: "x-api-key" | "bearer" | "jwt-login" | "greader" | "none";
    header?: string;
    secret?: {
      key?: string;
      username?: string;
      password?: string;
      user?: string;
      token?: string;
    };
    login_path?: string;
    token_path?: string;
  };
  // Map view fields (additive). `id` is the service name.
  id: string;
  title: string;                 // display name
  group: string;                 // Map view heading
  summary?: string;              // one plain line
  reach: Reach;                  // how its main address is reached
  addresses: Array<{ hostname: string; reach?: Reach }>;
  needs: Edge[];                 // what it needs to work
  used_by: Edge[];               // what needs it
  extra?: boolean;               // from map.yml extras, not a compose dir
  updated_at: string;
}

export interface Edge {
  service: string;
  why: string;
  // host: checked on the host and written in map.yml; notes: from notes only;
  // catalog: a `needs:` entry in the service's catalog.yml; auto: worked out
  // from other fields (Infisical keys, tailnet address).
  source: "host" | "notes" | "catalog" | "auto";
}

export interface HostInfo {
  name: string;
  ip: string;
  status: string;
  agentVersion?: string;
  uptimeSeconds?: number;
  containerCount?: number;
  cpuPct?: number;
  memPct?: number;
  diskPct?: number;
}

export interface InfrastructureRecord {
  cloudflared_routes: Array<{ hostname: string; service: string; port: number | null }>;
  hosts: HostInfo[];
  access_apps: Array<{ name: string; domain: string; policies: string[] }>;
}

export function buildCatalog(
  hints: ServiceCatalogFile[],
  beszel: BeszelState,
  tunnel: TunnelRoute[],
  access: AccessAppSummary[],
  reach?: ReachIndex,
  map?: MapFile,
): { services: ServiceRecord[]; infra: InfrastructureRecord; problems: string[] } {
  const services: ServiceRecord[] = [];

  // Quick lookup of running containers by name
  const runningByName = new Map<string, BeszelContainer>(
    beszel.containers.map((c) => [c.name, c]),
  );
  const runningByHost = new Set(beszel.containers.map((c) => `${c.systemName}/${c.name}`));

  for (const hint of hints) {
    const serviceName = hint.service;
    const absDir = hint._absDir;
    const facts = map?.services[serviceName] ?? {};

    // Static container info from compose.yml
    const composeProject = absDir ? readComposeForService(absDir) : { containers: [], networks: [] };
    const composeContainers = composeProject.containers;

    // Infer hostnames if not declared
    const hostnames = hint.hostnames ?? inferHostnames(serviceName, tunnel);

    // Expected containers: hint > compose > prefix-match in Beszel
    const expectedContainers =
      hint.containers ??
      (composeContainers.length > 0
        ? composeContainers.filter((c) => !c.oneShot).map((c) => c.name)
        : inferContainers(serviceName, beszel.containers));

    // When the host is known up front, only count containers Beszel sees on
    // that host: names like beszel-agent or private-dns exist on several.
    const pinnedHost = facts.host ?? hint.host;
    const isRunning = (n: string) => pinnedHost
      ? runningByHost.has(`${pinnedHost}/${n}`)
      : runningByName.has(n);
    const runningContainers = expectedContainers.filter(isRunning);
    const missingContainers = expectedContainers.filter((n) => !isRunning(n));

    // Determine host
    const hostFromContainers = expectedContainers
      .map((n) => runningByName.get(n)?.systemName)
      .find(Boolean);
    const host = facts.host ?? hint.host ?? hostFromContainers ?? "resolution";

    // Status
    let status: ServiceRecord["status"] = "unknown";
    if (expectedContainers.length === 0) {
      // map.yml extras with no containers listed: nothing to check
      status = hostnames.length > 0 || hint._extra ? "unknown" : "stopped";
    } else if (runningContainers.length === expectedContainers.length) {
      status = "running";
    } else if (runningContainers.length > 0) {
      status = "partial";
    } else {
      status = "stopped";
    }

    // Build per-container detail by merging compose + runtime
    const composeByName = new Map(composeContainers.map((c) => [c.name, c]));
    const allContainerNames = Array.from(new Set([
      ...expectedContainers,
      ...composeContainers.map((c) => c.name),
    ]));
    const containerDetails: ContainerDetail[] = allContainerNames.map((name) => {
      const c = composeByName.get(name);
      return {
        name,
        image: c?.image,
        ports: c?.ports,
        volumes: c?.volumes,
        envFile: c?.envFile,
        hasHealthcheck: c?.hasHealthcheck,
        dependsOn: c?.dependsOn,
        restart: c?.restart,
        networkMode: c?.networkMode,
        networks: c?.networks,
        ...(c?.oneShot ? { oneShot: true } : {}),
        running: isRunning(name),
      };
    });

    // Ports from tunnel routes (the only ports exposed publicly)
    const ports = hostnames
      .map((h) => tunnel.find((t) => t.hostname === h)?.port)
      .filter((p): p is number => typeof p === "number");

    // Access posture per hostname
    const accessInfo = hostnames.map((h) => {
      const app = matchAccess(access, h);
      const policies = app?.policies ?? [];
      const gated = policies.some((p) =>
        ["allow", "non_identity"].includes(p.decision),
      ) && !policies.some((p) => p.decision === "bypass" && p.identities.includes("everyone"));
      return { hostname: h, policies, gated };
    });

    const addresses = hostnames.map((h) => ({ hostname: h, reach: reach?.of(h) }));
    const reachOf: Reach =
      facts.reach ?? hint.reach ??
      addresses.find((a) => a.reach)?.reach ??
      // a name that is not in private DNS is a public one
      (hostnames.length > 0 ? "tunnel" : "internal");

    services.push({
      id: serviceName,
      title: facts.title ?? hint.title ?? serviceName,
      group: facts.group ?? hint.group ?? (hint.category ? hint.category[0].toUpperCase() + hint.category.slice(1) : "Other"),
      summary: facts.summary ?? hint.summary ?? hint.description,
      reach: reachOf,
      addresses,
      needs: [],
      used_by: [],
      ...(hint._extra ? { extra: true } : {}),
      name: serviceName,
      category: hint.category,
      type: hint.type ?? "app",
      description: hint.description,
      hostnames,
      containers: runningContainers,
      missingContainers,
      containerDetails,
      host,
      status,
      ports,
      access: accessInfo,
      infisical_secrets: hint.infisical_secrets ?? [],
      docs_url: hint.docs_url,
      tags: hint.tags ?? [],
      internal: hint.internal === true,
      networks: (() => {
        // Resolve compose-alias → real name for external networks.
        const aliasToReal = new Map<string, string>();
        for (const n of composeProject.networks) {
          if (n.external && n.realName) aliasToReal.set(n.name, n.realName);
        }
        const raw = [
          ...containerDetails.flatMap((c) => c.networks ?? []),
          ...composeProject.networks.map((n) => n.name),
        ];
        // Replace aliases with real names, deduplicate, drop "default".
        return Array.from(new Set(raw.map((n) => aliasToReal.get(n) ?? n)))
          .filter((n) => n !== "default");
      })(),
      paths: {
        docker_services: hint._extra ? "" : `/root/docker-services/${serviceName}`,
      },
      links: {
        beszel: `${BESZEL_BASE}/system/${encodeURIComponent(serviceName)}`,
        obsidian: `obsidian://open?vault=thesys-vault&file=${encodeURIComponent(
          `Homelab/Services/${serviceName}`,
        )}`,
      },
      icon_url: hint.icon === false
        ? undefined
        : `${ICONS_BASE}/${typeof hint.icon === "string" ? hint.icon : serviceName}.svg`,
      urls: buildUrls(serviceName, hostnames, containerDetails, hint),
      auth: hint.auth,
      updated_at: new Date().toISOString(),
    });
  }

  services.sort((a, b) => a.name.localeCompare(b.name));
  const problems = linkServices(services, hints, map);

  const infra: InfrastructureRecord = {
    cloudflared_routes: tunnel.map((t) => ({
      hostname: t.hostname,
      service: t.service,
      port: t.port,
    })),
    hosts: beszel.systems.map((s: BeszelSystem): HostInfo => ({
      name: s.name,
      ip: s.host,
      status: s.status,
      agentVersion: s.agentVersion,
      uptimeSeconds: s.uptimeSeconds,
      containerCount: s.containerCount,
      cpuPct: s.cpuPct,
      memPct: s.memPct,
      diskPct: s.diskPct,
    })),
    access_apps: access.map((a) => ({
      name: a.name,
      domain: a.domain,
      policies: a.policies.map((p) => `${p.decision}:${p.identities.join(",")}`),
    })),
  };

  return { services, infra, problems };
}

// Fill needs / used_by. Explicit facts win over worked-out ones for the same
// pair: map.yml links first, then catalog.yml `needs:`, then the automatic
// rules (map.yml `auto:`).
function linkServices(
  services: ServiceRecord[],
  hints: ServiceCatalogFile[],
  map?: MapFile,
): string[] {
  const byName = new Map(services.map((s) => [s.name, s]));
  const seen = new Map<string, Edge & { from: string }>();
  const problems: string[] = [];
  const add = (from: string, to: string, why: string, source: Edge["source"]) => {
    if (from === to) return;
    if (!byName.has(from) || !byName.has(to)) {
      problems.push(`unknown service in link: ${byName.has(from) ? to : from}`);
      return;
    }
    const key = `${from}>${to}`;
    if (!seen.has(key)) seen.set(key, { from, service: to, why, source });
  };

  for (const l of map?.links ?? []) add(l.from, l.to, l.why, l.source);

  for (const h of hints) {
    for (const n of h.needs ?? []) {
      if (typeof n === "string") add(h.service, n, "", "catalog");
      else if (n && typeof n.service === "string") add(h.service, n.service, n.why ?? "", "catalog");
    }
  }

  const auto = map?.auto ?? {};
  // A service on the same host whose name is `base` or starts with `base-`.
  const onHost = (base: string, host: string) =>
    services.find((s) => s.host === host && (s.name === base || s.name.startsWith(`${base}-`)));
  for (const s of services) {
    if (auto.secrets && s.infisical_secrets.length > 0) {
      add(s.name, auto.secrets, "its secrets are kept there", "auto");
    }
    if (s.reach === "tailnet") {
      for (const rule of auto.tailnet ?? []) {
        const target = onHost(rule.service, s.host);
        if (target) add(s.name, target.name, rule.why ?? "", "auto");
      }
    }
  }

  for (const e of seen.values()) {
    const { from, ...edge } = e;
    byName.get(from)!.needs.push(edge);
    byName.get(e.service)!.used_by.push({ service: from, why: e.why, source: e.source });
  }
  return [...new Set(problems)];
}

// Build the `urls` object — internal URL derived from the first container on
// thesys-net and its first published port; public URL from first hostname.
// Both can be overridden via `hint.urls`.
function buildUrls(
  serviceName: string,
  hostnames: string[],
  containerDetails: ContainerDetail[],
  hint: ServiceCatalogFile,
): ServiceRecord["urls"] {
  const override = hint.urls ?? {};
  // Internal: prefer first thesys-net container with a port, fallback to first container
  let internal = override.internal;
  if (!internal) {
    const onThesysNet = containerDetails.find((c) =>
      (c.networks ?? []).some((n) => n === "thesys-net"),
    );
    const pick = onThesysNet ?? containerDetails[0];
    if (pick?.ports?.length) {
      // Port format is "127.0.0.1:3350:3000" or "3000:3000" — take the container-side (last) port
      const first = pick.ports[0];
      const containerPort = first.split(":").pop();
      if (containerPort) internal = `http://${pick.name}:${containerPort}`;
    }
  }
  const publicUrl = hostnames[0] ? `https://${hostnames[0]}` : undefined;
  const out: NonNullable<ServiceRecord["urls"]> = {};
  if (internal) out.internal = internal;
  if (publicUrl) out.public = publicUrl;
  if (override.api_base_path) out.api_base_path = override.api_base_path;
  return Object.keys(out).length > 0 ? out : undefined;
}

function inferHostnames(service: string, tunnel: TunnelRoute[]): string[] {
  return tunnel
    .filter((t) => t.hostname.split(".")[0] === service)
    .map((t) => t.hostname);
}

function inferContainers(service: string, containers: BeszelContainer[]): string[] {
  return containers
    .filter((c) => c.name === service || c.name.startsWith(`${service}-`))
    .map((c) => c.name);
}
