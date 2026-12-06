// Reads what runs on each host outside the compose services: cron jobs,
// systemd timers and services, Windmill schedules, backup plans. A collector
// on the host writes <root>/catalog/state/jobs.json; this reads that file from
// every services root, so another host only needs the same collector and file.
//
// map.yml can add to a job by its id:
//   jobs:
//     <id>: { title, summary, services: [names], hide }
import fs from "node:fs";
import path from "node:path";

const ROOTS = (process.env.SERVICES_ROOT || "/services").split(":").filter(Boolean);
const STALE_MS = 20 * 60 * 1000;

export interface Job {
  id: string;
  kind: "cron" | "timer" | "service" | "windmill" | "backrest";
  name: string;
  title?: string;
  summary?: string;
  description?: string;
  host: string;
  schedule?: string;
  timezone?: string;
  user?: string;
  command: string;
  source?: string;
  log?: string;
  last_run?: string | null;
  next_run?: string | null;
  since?: string | null;
  state?: string;
  result: "ok" | "failed" | "stopped" | "off" | "unknown";
  enabled: boolean;
  services: string[];
}

export interface JobFacts {
  title?: string;
  summary?: string;
  services?: string[];
  hide?: boolean;
}

export interface JobsResult {
  jobs: Job[];
  hosts: Array<{ host: string; generatedAt?: string; stale: boolean }>;
  problems: string[];
}

export function readJobs(facts: Record<string, JobFacts>, known: Set<string>): JobsResult {
  const out: JobsResult = { jobs: [], hosts: [], problems: [] };
  for (const root of ROOTS) {
    const file = path.join(root, "catalog", "state", "jobs.json");
    if (!fs.existsSync(file)) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(file, "utf-8"));
      const at = doc.generatedAt ? Date.parse(doc.generatedAt) : NaN;
      const stale = !(at > Date.now() - STALE_MS);
      out.hosts.push({ host: doc.host, generatedAt: doc.generatedAt, stale });
      if (stale) out.problems.push(`job list from ${doc.host} is out of date (${doc.generatedAt ?? "no time"})`);
      for (const p of doc.problems ?? []) out.problems.push(`${doc.host}: ${p}`);
      for (const j of doc.jobs ?? []) {
        const f = facts[j.id] ?? {};
        if (f.hide) continue;
        const services = (f.services ?? j.services ?? []).filter((s: string) => known.has(s));
        out.jobs.push({ ...j, title: f.title, summary: f.summary, services });
      }
    } catch (e: any) {
      out.problems.push(`could not read ${file}: ${e.message}`);
    }
  }
  const ids = new Set(out.jobs.map((j) => j.id));
  for (const id of Object.keys(facts)) {
    if (!ids.has(id) && !facts[id]?.hide) out.problems.push(`unknown job in map.yml: ${id}`);
  }
  return out;
}
