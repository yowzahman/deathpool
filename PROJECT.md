# Project Overview — Death Pool

Multi-year Death Pool tracker, pre-season Entry Portal, and automated Grim News Feed running on Cloudflare Workers with D1 and Workers AI.

- **Live URL:** `https://deathpool.yowzahdesign.com`
- **Project Root:** `/home/antigravity/yowzahman/deathpool`

## Folder Structure

```text
.
├── src/                  # Cloudflare Worker backend (TypeScript)
│   ├── index.ts          # HTTP router (/api/*), asset serving, cron handler
│   ├── scoring.ts        # Scoring engine, bonuses, finalization & standings
│   ├── sentinel.ts       # Automated Grim News Feed scan (D1 + Workers AI)
│   └── wikidata.ts       # Celebrity search & batch death checks
├── public/               # Static frontend SPA served via ASSETS binding
│   ├── index.html        # App shell, header, marquee, tab navigation
│   ├── app.js            # Client-side views, entry portal & admin panel
│   ├── styles.css        # Dark slate/crimson theme & component styles
│   ├── assets/
│   │   └── background.jpg
│   └── data/
│       ├── seasons.json  # Season index & default active season (2027)
│       ├── 2026.json     # 2026 season seed data
│       └── 2027.json     # 2027 season template
├── migrations/           # Cloudflare D1 SQL migrations
│   ├── 0001_init.sql
│   ├── 0002_drafts.sql
│   ├── 0003_optional_password.sql
│   └── 0004_enable_2026_live.sql
├── tests/                # Vitest unit tests
│   ├── scoring.test.ts
│   └── wikidata.test.ts
├── wrangler.jsonc        # Worker config, bindings, cron trigger & vars
├── package.json          # npm scripts & dev dependencies
├── tsconfig.json         # TypeScript configuration
├── worker-configuration.d.ts # Generated Cloudflare binding types
├── AGENTS.md             # Repository rules & conventions for agents
├── PROJECT.md            # Concise architecture, file map & commands
└── README.md             # Season updates, rollover & cutover checklist
```

## Key Technologies & Bindings

- **Runtime & Hosting:** Cloudflare Workers (`wrangler` v4) with static assets binding (`ASSETS`) and `single-page-application` fallback (`run_worker_first: ["/api/*"]`).
- **Database:** Cloudflare D1 (`DB` binding → `deathpool-db`), migrations in `migrations/`.
- **AI & Automation:** Workers AI (`AI` binding) + scheduled cron trigger (`0 */6 * * *`) running Grim News Feed checks every 6 hours.
- **Language & Tooling:** TypeScript (`src/`), vanilla HTML/CSS/ES JavaScript (`public/` — no frontend framework or bundler step), Vitest (`tests/`).
- **External Data:** Wikidata / Wikipedia APIs for celebrity search and death verification.
- **Secrets & Vars:** `ACTIVE_SEASON` (`"2027"`), `DEFAULT_TIMEZONE` (`"America/Bogota"`), and the `ADMIN_PASSWORD` Worker secret.

## Commands

Run from `/home/antigravity/yowzahman/deathpool`:

```bash
# Install dependencies
npm install

# Run unit tests
npm test

# Type-check Worker code
npx tsc --noEmit

# Apply D1 migrations locally / remotely
npm run db:migrate:local
npm run db:migrate:remote

# Start local dev server
npm run dev

# Regenerate Cloudflare binding types (after wrangler.jsonc changes)
npm run types

# Deploy to Cloudflare Workers
npm run deploy
```

> **Note:** Pushing changes to `main` does not replace `npm run deploy` unless connected to Cloudflare Workers Builds; run `npm run deploy` (and `npm run db:migrate:remote` if new migrations were added) to update production.
