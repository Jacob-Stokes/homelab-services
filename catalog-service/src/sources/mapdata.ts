// Reads catalog/map.yml: the facts the Map view needs that no running system
// can tell us. Everything is keyed by catalog service name.
//
//   services:   per-service display facts
//     <name>: { title, group, summary, reach, host, hide }
//   extras:     things that are not compose projects on a scanned host
//               (systemd units, other servers). Same fields as catalog.yml
//               plus title/group/summary/reach; `name` is required.
//   links:      "a b > c d : why" — each of a, b needs each of c, d.
//               Add " : notes" at the end when it comes from notes and was
//               not checked on the host.
//   auto:       rules for links nobody has to write down (see MapAuto)
//   flows:      [{ title, steps: [{ text, ids: [names] }] }]
//   jobs:       <job id>: { title, summary, services: [names], hide } (see jobs.ts)
//
// Optional; with no file the Map view still draws, grouped by category.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { ServiceCatalogFile } from "./catalogs.js";
import type { JobFacts } from "./jobs.js";

const ROOT = (process.env.SERVICES_ROOT || "/services").split(":")[0];
const MAP_PATH = process.env.MAP_PATH || path.join(ROOT, "catalog", "map.yml");

export interface MapServiceFacts {
  title?: string;
  group?: string;
  summary?: string;
  reach?: "tailnet" | "tunnel" | "internal";
  host?: string;
  hide?: boolean; // leave it off the Map view (still in the List view)
}

export interface MapLink {
  from: string;
  to: string;
  why: string;
  source: "host" | "notes";
}

export interface MapFlow {
  title: string;
  steps: Array<{ text: string; ids: string[] }>;
}

// Rules for links nobody has to write down:
//   secrets: <name>  every service with Infisical keys needs <name>
//   tailnet: [{ service, why }]  every tailnet service needs, on its own host,
//            the service called <service> (or <service>-something)
export interface MapAuto {
  secrets?: string;
  tailnet?: Array<{ service: string; why?: string }>;
}

export interface MapFile {
  auto: MapAuto;
  services: Record<string, MapServiceFacts>;
  extras: ServiceCatalogFile[];
  links: MapLink[];
  flows: MapFlow[];
  jobs: Record<string, JobFacts>;
}

export function parseLinks(lines: unknown): MapLink[] {
  if (!Array.isArray(lines)) return [];
  const out: MapLink[] = [];
  for (const raw of lines) {
    if (typeof raw !== "string") continue;
    const [lhs, why = "", src = ""] = raw.split(" : ").map((x) => x.trim());
    const [froms, tos] = (lhs ?? "").split(">").map((x) => (x ?? "").trim().split(/\s+/).filter(Boolean));
    if (!froms?.length || !tos?.length) continue;
    for (const a of froms) for (const b of tos) {
      out.push({ from: a, to: b, why, source: src === "notes" ? "notes" : "host" });
    }
  }
  return out;
}

export function readMap(): MapFile {
  const empty: MapFile = { auto: {}, services: {}, extras: [], links: [], flows: [], jobs: {} };
  if (!fs.existsSync(MAP_PATH)) return empty;
  try {
    const doc = YAML.parse(fs.readFileSync(MAP_PATH, "utf-8")) || {};
    const extras: ServiceCatalogFile[] = (Array.isArray(doc.extras) ? doc.extras : [])
      .filter((e: any) => e && typeof e.name === "string")
      .map((e: any) => {
        const { name, ...rest } = e;
        return { service: name, ...rest, _extra: true } as ServiceCatalogFile;
      });
    const flows: MapFlow[] = (Array.isArray(doc.flows) ? doc.flows : []).map((f: any) => ({
      title: String(f?.title ?? ""),
      steps: (Array.isArray(f?.steps) ? f.steps : []).map((s: any) =>
        typeof s === "string"
          ? { text: s, ids: [] }
          : { text: String(s?.text ?? ""), ids: Array.isArray(s?.ids) ? s.ids.map(String) : [] },
      ),
    }));
    return {
      auto: doc.auto && typeof doc.auto === "object" ? doc.auto : {},
      services: doc.services && typeof doc.services === "object" ? doc.services : {},
      extras,
      links: parseLinks(doc.links),
      flows,
      jobs: doc.jobs && typeof doc.jobs === "object" ? doc.jobs : {},
    };
  } catch (e) {
    console.error("map.yml parse failed:", e);
    return empty;
  }
}
