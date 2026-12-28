# 💀 Yowzah Death Pool — Multi-Year Cloud Edition

A 100% cloud-native, multi-year Death Pool tracker, **2027 Entry Portal**, historical archive, and automated **Reaper Sentinel** running on **Cloudflare Workers** (Static Assets + D1 + Workers AI + Cron Triggers). Zero Mac Mini required.

- **Staging / 2027 Entry Portal:** `https://deathpool2027.yowzahdesign.com`
- **Live Domain (after Jan 2027 cutover):** `https://deathpool.yowzahdesign.com`
- **Commissioner Console:** `https://deathpool2027.yowzahdesign.com/admin`

---

## Architecture Overview

| Layer | Implementation |
|---|---|
| **Frontend** | Pure static HTML/CSS/Vanilla ES Modules in `public/` (zero build step) |
| **Multi-Year Archive** | `public/data/seasons.json` + per-season files (`public/data/2026.json`, `public/data/2027.json`) |
| **Live 2027 Entries & Admin State** | Cloudflare D1 (`deathpool-db`) — seals all 2027 picks until `Jan 4, 2027 11:59 PM COT` |
| **Celebrity Lookup** | Live Wikidata + Wikipedia API (`/api/lookup`) verifies birth dates/ages and blocks already-deceased picks |
| **Automated Reaper Sentinel** | Cloudflare Cron Trigger (`0 */6 * * *`, every 6 hours): auto-confirms deaths via Wikidata `P570` + Wikipedia cross-check (with 1-click Admin Undo), and monitors Google News RSS filtered by **Cloudflare Workers AI** (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) |

---

## Local Development

```bash
npm install
npm run db:migrate:local
# Set a local admin password for testing (never commit .dev.vars):
echo 'ADMIN_PASSWORD=your-local-dev-password' > .dev.vars
npm run dev
```

Run scoring & reconciliation unit tests (verifies exact 2026 scores and all 7 bonus rules):

```bash
npm test
npx tsc --noEmit
```

---

## 1. Updating the 2027 Season (Admin Console or `public/data/2027.json`)

You can manage the active 2027 season in **two complementary ways**:

### Option A — Commissioner `/admin` Panel (Fastest Day-to-Day)
1. Visit `/admin` and sign in with your Commissioner Password (`ADMIN_PASSWORD` Worker secret).
2. **Inspect / Edit / Delete Entries:** View all submitted 2027 rosters even while picks are sealed from the public.
3. **Lock & Reveal Rosters:** Click **Lock Season & Reveal All 2027 Rosters** (or let it unlock automatically at `Jan 4, 2027 11:59 PM COT`).
4. **Confirm or Undo Deaths & Bonuses:**
   - Automated Sentinel auto-scores confirmed Wikidata + Wikipedia deaths every 6 hours. If an auto-detection is ever wrong, click **Undo Death** in `/admin` (this marks it suppressed so Sentinel will never re-add it).
   - To manually confirm a death or award **Crime (+10)**, **Suicide (+20)**, or **Birthday Death (+50)** bonuses, use the **Confirm Death & Bonuses** form. **First Blood (+10)**, **Two-Fer (+30)**, **Last Blood (+20)**, and **Quantity, not Quality (+30)** are computed automatically.
5. **Run Sentinel Scan Now:** Trigger an immediate Wikidata + News RSS + Workers AI scan anytime from `/admin`.

### Option B — Editing `public/data/2027.json` & Pushing to GitHub
1. Edit [`public/data/2027.json`](public/data/2027.json) (or download a fresh snapshot from `/admin` → **Export `2027.json`** and replace `public/data/2027.json`).
2. Commit and push to `main`:
   ```bash
   git add public/data/2027.json
   git commit -m "Update 2027 season snapshot"
   git push origin main
   ```
3. Deploy the update to Cloudflare:
   ```bash
   npm run deploy
   ```
   *(Or connect this repo to Cloudflare Workers Builds in **Cloudflare Dashboard → Workers & Pages → `deathpool` → Settings → Build** so every push to `main` deploys automatically.)*

### Rotating the Commissioner Password
```bash
npx wrangler secret put ADMIN_PASSWORD
```

---

## 2. Rolling Over to a New Season (2028+)

At the end of every season (early January):

1. **Snapshot the finishing year:**
   - Open `/admin`, finalize any last-day bonuses, and click **Export `2027.json`**.
   - Save that file to `public/data/2027.json`, setting `"status": "archived"` and `"seasonFinalized": true` (this automatically awards **Quantity, not Quality (+30)** and **Last Blood (+20)** if eligible).
2. **Create the new season template:**
   - Copy `public/data/2027.json` structure to `public/data/2028.json` with empty `"players": []`, `"celebrities": {}`, `"sentinel": []`, `"status": "open"`, `"entriesLocked": false`, `"entryDeadline": "2028-01-04T23:59:59-05:00"`, `"eligibleStart": "2028-01-05"`, `"eligibleEnd": "2028-12-31"`.
3. **Update `public/data/seasons.json`:**
   - Change `2027` to `"status": "archived", "liveApi": false`.
   - Add `2028` at the top of `"seasons"` and set `"defaultSeason": 2028`.
4. **Seed D1 for the new year:**
   ```bash
   npx wrangler d1 execute deathpool-db --remote --command \
     "INSERT OR IGNORE INTO season_settings (season, status, entries_locked, entry_deadline_iso, eligible_start, eligible_end, picks_per_player) VALUES (2028, 'open', 0, '2028-01-04T23:59:59-05:00', '2028-01-05', '2028-12-31', 20);"
   ```
5. **Update `ACTIVE_SEASON` in `wrangler.jsonc`** to `"2028"`, commit, push, and run `npm run deploy`.

---

## 3. January Cutover Checklist (`deathpool.yowzahdesign.com`)

Right now, `deathpool2027.yowzahdesign.com` runs the new cloud Worker while `deathpool.yowzahdesign.com` still points to the legacy 2026 site via Cloudflare Tunnel (`0b6eb77f-3e9c-4a2d-84f0-fc2680d480d4.cfargotunnel.com`).

When 2026 finishes and you're ready to cut `deathpool.yowzahdesign.com` over to the new multi-year Cloudflare app:

- [ ] **Step 1 — Finalize 2026 archive:** If anyone on the 2026 rosters passes between Dec 24 and Dec 31, 2026, update `public/data/2026.json` (and set `"seasonFinalized": true` after Dec 31 so **Quantity, not Quality (+30)** is awarded), push, and deploy.
- [ ] **Step 2 — Remove legacy DNS CNAME:** In **Cloudflare Dashboard → `yowzahdesign.com` → DNS → Records**, delete the old CNAME record:
  - `deathpool.yowzahdesign.com` → `0b6eb77f-3e9c-4a2d-84f0-fc2680d480d4.cfargotunnel.com`
- [ ] **Step 3 — Attach Custom Domain to the `deathpool` Worker:**
  - Go to **Cloudflare Dashboard → Workers & Pages → `deathpool` → Settings → Domains & Routes → + Add → Custom Domain**.
  - Enter `deathpool.yowzahdesign.com` and save. Cloudflare automatically creates the Worker DNS record and issues an Edge SSL/TLS certificate.
- [ ] **Step 4 — Verify SSL & Live Routes:**
  - Open `https://deathpool.yowzahdesign.com` and confirm valid HTTPS padlock (no 525/526/1033 errors).
  - Verify `https://deathpool.yowzahdesign.com/?season=2026` loads the complete 2026 archive and `https://deathpool.yowzahdesign.com/?season=2027` loads 2027.
  - Verify `https://deathpool.yowzahdesign.com/api/health` returns `{"ok":true,"activeSeason":2027,...}`.
- [ ] **Step 5 — Optional redirect or keep alias:** You can keep `deathpool2027.yowzahdesign.com` attached as a secondary alias or remove it once everyone uses `deathpool.yowzahdesign.com`.

---

## 4. Shutting Down the Old 2026 Mac Mini Hosting Service

Once `https://deathpool.yowzahdesign.com` is confirmed live on the Cloudflare Worker:

1. **Remove the tunnel ingress route in Cloudflare Zero Trust:**
   - Open **Cloudflare Zero Trust → Networks → Tunnels** → select the tunnel with ID `0b6eb77f-3e9c-4a2d-84f0-fc2680d480d4`.
   - Under **Public Hostname**, delete the `deathpool.yowzahdesign.com` route. *(Leave your other hostnames—`deranged`, `guide`, `number`, `superbowl`—untouched!)*
2. **Stop the Next.js Death Pool server on your Mac Mini:**
   - SSH or open Terminal on the Mac Mini and stop whichever process manager runs the 2026 app:
     ```bash
     # Check what is listening on your Death Pool port (often 3000/3001)
     lsof -iTCP -sTCP:LISTEN -nP | grep -i node

     # If managed by PM2:
     pm2 list
     pm2 stop deathpool && pm2 delete deathpool && pm2 save

     # If managed by launchd:
     launchctl list | grep -i deathpool
     # launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/<your-deathpool-plist>.plist

     # If managed by Docker:
     docker ps | grep -i deathpool
     ```
3. **Confirm independence:** Temporarily pause or disconnect the Mac Mini (or verify zero hits in its local server logs while refreshing `https://deathpool.yowzahdesign.com`) to confirm the Death Pool now runs 100% in Cloudflare's cloud.
