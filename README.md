# homelab-services

Two small homelab services, split out so their images can stay public on
`ghcr.io` while the rest of the source lives in a private monorepo.

| Service | Image | What it does |
|---|---|---|
| `catalog-service/` | `ghcr.io/jacob-stokes/catalog-service` | Service inventory + REST API (joins Beszel + cloudflared + Cloudflare Access + per-service catalog.yml hints). |
| `cost-tracker/` | `ghcr.io/jacob-stokes/cost-tracker` | Tracks Claude Code / Codex agent usage cost, with a small dashboard. |

CI builds and pushes both images to `ghcr.io/jacob-stokes/<service>` on every
push to `main` (`.github/workflows/build.yml`, auto-discovers any top-level
dir with a `Dockerfile`).

Each service is runnable on its own — see its `.env.example` and `Dockerfile`
for the contract. Compose files live outside this repo, alongside the rest
of the homelab's docker-services.
