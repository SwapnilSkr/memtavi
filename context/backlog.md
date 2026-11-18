---
id: backlog
when: choosing the next slice, checking remaining product or hardening work
holds: Remaining product, hardening, deployment and deferred items, in priority order
links: status, gl-decisions
---

# Backlog

Ordered by product value per unit of risk. Remove items as they land.

## Phase 5, hardening

- ~~Backup/restore rehearsal~~ (schema-only RTO 0.37–0.44 s; one 10k-page run, RTO 2.132 s, dump 1.6 MB because the embeddings were identical). Repeat with distinct embeddings before using the number.

## Product gaps


- **Eval quality**: 15% exact / 0.205 F1 on a 20-question slice, 37 reviews; run full LoCoMo before tuning prompts.

- **SDK publishing**: npm and PyPI accounts, licence; then optionally rebase the CLI/MCP on `@memtavi/sdk`.

## Deployment

- API and worker are not hosted; only S3 and CloudFront exist.
- Custom domain + ACM certificate for CloudFront (TLS 1.2 minimum).
- CloudFront standard logging v2, AWS Budget alarm.
- Update the storage stack (worker `s3:ListBucket` on source prefixes, for retention).
- Attach `memtavi-storage-*` policies to task roles; stop using the root CLI identity.
- Choose a hosting shape: single VPS + systemd, Fly/Render, or ECS/Fargate.

## Deferred by decision

- **OAuth connector**: blocked on human login; do not fake a consent flow.
- **Phase 6 extras**: daily briefs, Slack, Telegram, MCP Apps, audio transcription.
