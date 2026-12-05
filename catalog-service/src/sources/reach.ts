// Works out how each hostname is reached, from the files that decide it:
//   - tailnet: the name is in private DNS (private-dns/private.hosts) or has
//     a site block in Caddy (caddy/Caddyfile). Both are tailnet-only.
//   - tunnel:  the name is a route in this host's cloudflared config.
// Hostnames that appear in neither are unknown here (another host's tunnel,
// for example); a catalog.yml `reach:` or map.yml entry can say instead.
import fs from "node:fs";
import path from "node:path";
import { TunnelRoute } from "./tunnel.js";

export type Reach = "tailnet" | "tunnel" | "internal";

const ROOTS = (process.env.SERVICES_ROOT || "/services").split(":").filter(Boolean);

function readIfExists(file: string): string {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch {
    return "";
  }
}

// Names answered by private DNS, with the IP each points at.
export function readPrivateNames(): Map<string, string> {
  const names = new Map<string, string>();
  for (const root of ROOTS) {
    const text = readIfExists(path.join(root, "private-dns", "private.hosts"));
    for (const raw of text.split("\n")) {
      const line = raw.replace(/#.*/, "").trim();
      if (!line) continue;
      const [ip, ...hosts] = line.split(/\s+/);
      for (const h of hosts) if (!names.has(h)) names.set(h.toLowerCase(), ip);
    }
  }
  return names;
}

// Site addresses from every Caddyfile under the roots (caddy/, caddy-*/).
export function readCaddySites(): Set<string> {
  const sites = new Set<string>();
  for (const root of ROOTS) {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(root).filter((d) => d === "caddy" || d.startsWith("caddy-"));
    } catch {
      continue;
    }
    for (const d of dirs) {
      const text = readIfExists(path.join(root, d, "Caddyfile"));
      for (const raw of text.split("\n")) {
        // A site block starts at column 0: "name.example.com {" or "a, b {"
        const m = raw.match(/^([^\s#(][^{]*)\{\s*$/);
        if (!m) continue;
        for (const addr of m[1].split(/[\s,]+/).filter(Boolean)) {
          const host = addr.replace(/^https?:\/\//, "").replace(/:\d+$/, "").toLowerCase();
          if (host.includes("*")) continue; // wildcard catch-alls are not a service
          sites.add(host);
        }
      }
    }
  }
  return sites;
}

export interface ReachIndex {
  of(hostname: string): Reach | undefined;
}

export function buildReachIndex(tunnel: TunnelRoute[]): ReachIndex {
  const priv = readPrivateNames();
  const caddy = readCaddySites();
  const tun = new Set(tunnel.map((t) => t.hostname.toLowerCase()));
  return {
    of(hostname: string) {
      const h = hostname.toLowerCase().split("/")[0];
      // A name in private DNS resolves to the tailnet address for tailnet
      // clients even if a tunnel also serves some of its paths publicly.
      if (priv.has(h) || caddy.has(h)) return "tailnet";
      if (tun.has(h)) return "tunnel";
      return undefined;
    },
  };
}
