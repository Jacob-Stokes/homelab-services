// Icon URLs are guessed from the service name (selfh.st icons), and many
// guesses don't exist. A browser drawing a missing icon reserves its space
// until the image fails, so the row jumps. This checks each icon once
// against the icon server (ICONS_CHECK_URL, reached directly, not through
// the public address) and remembers the answer, so missing ones are left
// out of the records.

const ICONS_CHECK_URL = (process.env.ICONS_CHECK_URL || "").replace(/\/$/, "");
const FOUND_FOR_MS = 6 * 3600_000;   // an icon that exists rarely disappears
const MISSING_FOR_MS = 10 * 60_000;  // a newly added icon shows within 10 min

const seen = new Map<string, { ok: boolean; at: number }>();

async function exists(file: string): Promise<boolean | undefined> {
  const hit = seen.get(file);
  if (hit && Date.now() - hit.at < (hit.ok ? FOUND_FOR_MS : MISSING_FOR_MS)) return hit.ok;
  try {
    const r = await fetch(`${ICONS_CHECK_URL}/${encodeURIComponent(file)}`, { method: "HEAD", signal: AbortSignal.timeout(3000) });
    const ok = r.ok;
    seen.set(file, { ok, at: Date.now() });
    return ok;
  } catch {
    return hit?.ok; // icon server unreachable: keep the last answer, or show it
  }
}

/** The URLs among `urls` whose icon file is known not to exist. */
export async function missingIcons(urls: string[]): Promise<Set<string>> {
  if (!ICONS_CHECK_URL) return new Set();
  const unique = [...new Set(urls)];
  const answers = await Promise.all(unique.map((u) => exists(u.split("/").pop() || "")));
  return new Set(unique.filter((_, i) => answers[i] === false));
}
