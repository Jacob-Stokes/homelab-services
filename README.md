# homelab-services

[`catalog-service/`](catalog-service/) provides a service inventory and REST API
from Beszel, cloudflared, Cloudflare Access, and per-service catalog files.

CI publishes `ghcr.io/jacob-stokes/catalog-service` on pushes to `main`.
See [the example environment](catalog-service/.env.example) and
[Dockerfile](catalog-service/Dockerfile) for configuration. Deployment
Compose files live outside this repository.
