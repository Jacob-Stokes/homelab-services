// Parses compose.yml files in each service dir to extract per-container static
// metadata (image, ports, volumes, healthcheck presence). Beszel doesn't expose
// these — the compose file is the source of truth.
//
// Read roughly the way `docker compose` reads it: variables (${VAR:-default}
// etc.) come from the service dir's .env, services in profiles that aren't
// active (COMPOSE_PROFILES) are left out, `include:`d files are followed, and
// compose.override.yml / docker-compose.override.yml is merged in.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

export interface ContainerCompose {
  name: string;        // container_name or `<service>_<key>`
  service: string;     // compose service key (the YAML key under `services:`)
  image?: string;
  ports: string[];     // raw entries from `ports:` (e.g. "127.0.0.1:3350:3000")
  volumes: string[];   // raw entries from `volumes:`
  envFile?: string;    // first entry in `env_file:` if present
  hasHealthcheck: boolean;
  dependsOn: string[];
  restart?: string;
  networkMode?: string;
  networks: string[];  // network names this container is connected to
  oneShot: boolean;    // runs to completion, so not expected to be up: another service waits for it to finish, or it never restarts once done (restart "no" / "on-failure")
}

// Top-level network info for the whole compose project.
export interface ComposeNetwork {
  name: string;        // key in the top-level `networks:` block
  external: boolean;
  realName?: string;   // `name:` field if specified (e.g. beszel_default)
}

export interface ComposeProject {
  containers: ContainerCompose[];
  networks: ComposeNetwork[];
}

const COMPOSE_FILES = ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"];
const OVERRIDE_FILES = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];

function findFile(dir: string, names: string[]): string | undefined {
  for (const f of names) {
    const p = path.join(dir, f);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

// KEY=value lines, optionally quoted; no expansion inside values.
export function readDotEnv(file: string): Record<string, string> {
  const env: Record<string, string> = {};
  let text: string;
  try { text = fs.readFileSync(file, "utf-8"); } catch { return env; }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    const q = v.match(/^"(.*)"$/) ?? v.match(/^'(.*)'$/);
    if (q) v = q[1];
    else v = v.replace(/\s+#.*$/, "");
    env[m[1]] = v;
  }
  return env;
}

// Compose's variable syntax: $$, $VAR, ${VAR}, ${VAR:-default}, ${VAR-default},
// ${VAR:?err}, ${VAR?err}, ${VAR:+alt}, ${VAR+alt}. Unset without a default → "".
export function interpolate(s: string, env: Record<string, string>): string {
  return s.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])((?:[^{}]|\{[^{}]*\})*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
    (all, name, op, arg, bare) => {
      if (all === "$$") return "$";
      if (bare) return env[bare] ?? "";
      const val = env[name];
      const set = val !== undefined, nonEmpty = set && val !== "";
      switch (op) {
        case ":-": return nonEmpty ? val : interpolate(arg ?? "", env);
        case "-": return set ? val : interpolate(arg ?? "", env);
        case ":+": return nonEmpty ? interpolate(arg ?? "", env) : "";
        case "+": return set ? interpolate(arg ?? "", env) : "";
        default: return val ?? "";     // :? and ? — an error in Compose; empty here
      }
    });
}

function interpolateDeep(v: unknown, env: Record<string, string>): unknown {
  if (typeof v === "string") return interpolate(v, env);
  if (Array.isArray(v)) return v.map((x) => interpolateDeep(x, env));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, interpolateDeep(x, env)]));
  }
  return v;
}

function loadYaml(file: string, env: Record<string, string>): any {
  try {
    return interpolateDeep(YAML.parse(fs.readFileSync(file, "utf-8"), { merge: true }), env);
  } catch {
    return undefined;
  }
}

// Names a service lists under networks:, whether a list or a map.
function networkNames(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (v && typeof v === "object") return Object.keys(v as Record<string, unknown>);
  return [];
}

// Compose's override merge, for the fields read here: lists are appended
// (ports, volumes, networks), everything else replaced.
function mergeService(base: any, over: any): any {
  const out = { ...(base ?? {}) };
  for (const [k, v] of Object.entries(over ?? {})) {
    if ((k === "ports" || k === "volumes") && Array.isArray(out[k]) && Array.isArray(v)) out[k] = [...out[k], ...v];
    else if (k === "networks") out[k] = Array.from(new Set([...networkNames(out[k]), ...networkNames(v)]));
    else out[k] = v;
  }
  return out;
}

// Services and top-level networks from a file and everything it includes.
function collect(file: string, env: Record<string, string>, seen: Set<string>): { services: Record<string, any>; networks: Record<string, any> } {
  const out = { services: {} as Record<string, any>, networks: {} as Record<string, any> };
  if (seen.has(file)) return out;
  seen.add(file);
  const doc = loadYaml(file, env);
  if (!doc || typeof doc !== "object") return out;
  const includes = Array.isArray(doc.include) ? doc.include : [];
  for (const inc of includes) {
    const paths = typeof inc === "string" ? [inc] : Array.isArray(inc?.path) ? inc.path : [inc?.path];
    for (const p of paths) {
      if (typeof p !== "string") continue;
      const sub = collect(path.resolve(path.dirname(file), p), env, seen);
      Object.assign(out.services, sub.services);
      Object.assign(out.networks, sub.networks);
    }
  }
  Object.assign(out.services, doc.services ?? {});
  Object.assign(out.networks, doc.networks ?? {});
  return out;
}

function asStringArray(v: unknown): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  if (typeof v === "string") return [v];
  if (typeof v === "object") {
    return Object.entries(v as Record<string, unknown>).map(([k, val]) => `${k}=${val}`);
  }
  return [];
}

function dependsOnArray(v: unknown): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
  if (typeof v === "object") return Object.keys(v as Record<string, unknown>);
  return [];
}

function parseTopLevelNetworks(doc: any): ComposeNetwork[] {
  const nets = doc?.networks;
  if (!nets || typeof nets !== "object") return [];
  return Object.entries(nets).map(([key, val]: [string, any]) => ({
    name: key,
    external: !!(val?.external),
    realName: typeof val?.name === "string" ? val.name : undefined,
  }));
}

export function readComposeForService(serviceDir: string): ComposeProject {
  const file = findFile(serviceDir, COMPOSE_FILES);
  if (!file) return { containers: [], networks: [] };
  const env = readDotEnv(path.join(serviceDir, ".env"));
  const project = collect(file, env, new Set());
  const override = findFile(serviceDir, OVERRIDE_FILES);
  if (override) {
    const doc = loadYaml(override, env);
    for (const [key, svc] of Object.entries(doc?.services ?? {})) project.services[key] = mergeService(project.services[key], svc);
    Object.assign(project.networks, doc?.networks ?? {});
  }
  const active = new Set((env.COMPOSE_PROFILES ?? "").split(",").map((p) => p.trim()).filter(Boolean));
  const topNetworks = parseTopLevelNetworks({ networks: project.networks });
  // one-shots: services another one waits on with condition service_completed_successfully
  const oneShots = new Set<string>();
  for (const svc of Object.values(project.services) as any[]) {
    const dep = svc?.depends_on;
    if (dep && typeof dep === "object" && !Array.isArray(dep)) {
      for (const [name, cond] of Object.entries(dep)) if ((cond as any)?.condition === "service_completed_successfully") oneShots.add(name);
    }
  }
  const containers: ContainerCompose[] = [];
  for (const [key, raw] of Object.entries(project.services)) {
    const svc = raw as any;
    // a service with profiles only runs when one of them is active
    if (Array.isArray(svc?.profiles) && svc.profiles.length && !svc.profiles.some((p: string) => active.has(p))) continue;
    const containerName: string = svc?.container_name ?? key;
    const first = Array.isArray(svc?.env_file) ? svc.env_file[0] : svc?.env_file;
    const envFile = typeof first === "object" && first ? first.path : first;
    containers.push({
      name: containerName,
      service: key,
      image: typeof svc?.image === "string" ? svc.image : undefined,
      ports: asStringArray(svc?.ports),
      volumes: asStringArray(svc?.volumes),
      envFile: typeof envFile === "string" ? envFile : undefined,
      hasHealthcheck: !!svc?.healthcheck,
      dependsOn: dependsOnArray(svc?.depends_on),
      restart: typeof svc?.restart === "string" ? svc.restart : undefined,
      networkMode: typeof svc?.network_mode === "string" ? svc.network_mode : undefined,
      networks: networkNames(svc?.networks),
      oneShot: oneShots.has(key) || svc?.restart === "no" || svc?.restart === "on-failure",
    });
  }
  return { containers, networks: topNetworks };
}
