# My News: personal news

A home-screen web app for iPhone and Mac. It covers:

- **Startups & VC**: the latest UK funding rounds from [Soapbox](https://www.soapbox.vc) (read from its sitemap, since it has no RSS)
- **AI & Tech**
- **AI Methods** (Claude Code, agents, MCP, prompting)
- **Music**: all genres except country, with UK and underground rap weighted up
- **Releases**: your artists plus release and chart news
- **Politics**, **Economy** and **UK**, each with "why it matters to you" notes
- **World**, **Science & Space** and **Sport** (football first)
- On your Mac only: top posts of the day from Reddit (r/worldnews, r/ukpolitics, r/hiphopheads, r/soccer and more) mixed into the tabs. Reddit blocks GitHub's servers, so the online version skips them. X/Twitter has no free feed, so it isn't included.
- **Saved**: synced bookmarks

Big stories also send an alert to your phone.

```
GitHub Action (every 10 min) ── node scripts/build.mjs
   ├─ RSS feeds (sources.json) → filter, score, dedupe → public/data/news.json
   ├─ MusicBrainz (artists.json) → public/data/releases.json
   ├─ Claude Haiku → "why it matters" notes (politics/economy/UK, each story once)
   └─ ntfy.sh → phone alerts for big stories
GitHub Pages serves public/ ── bookmarks sync via Cloudflare Worker (worker/)
```

## For You (personalised swipe home)
For You is the full-screen swipe feed My News opens on: one story at a time (↓/J next, ↑/K back, Enter read, S save).
`public/taste.js` learns from **how long you read** and **what you follow**:
- Time with an article open, or a card on screen, nudges weights for its category, source and keywords. Flicking past quickly counts slightly against them.
- Weights fade with a 10-day half-life, so the feed follows your current interests.
- Following a source or name (the **+** chips on each card) gives it a lasting boost. Manage follows in Settings.
- About 1 in 5 stories is deliberately outside your usual interests, marked ✦ something new.
- The feed never ends: unseen stories first, then the best of what you've seen.

Everything is stored on the device only.

The ◐ button in the header switches the theme: Auto (follows your device), Light or Dark. It is remembered on each device. Motion uses the transitions.dev token scale (`--duration-*`, `--ease-*` in `public/style.css`) and switches off when the device asks for reduced motion.

## Markets
- The Markets tab shows the top 50 S&P 500 stocks (by size), indices (S&P 500, Nasdaq, Dow, FTSE 100), commodities (gold, silver, WTI and Brent oil, natural gas), crypto (BTC, ETH), GBP/USD, GBP/EUR, the UK 10-year gilt yield and the Bank of England rate.
- Refreshes every 5 minutes while open.
- Tap any market for a Stocks-style pop-up: price and change, previous close, a chart for 1D, 1W, 1M, 3M, 6M, YTD, 1Y or 5Y with price and time axes, the day's stats (open, high, low, volume, average volume, 52-week range) and related stories.
- On every other tab, markets scroll by in a column on the left (wide screens) or a strip along the bottom (iPhone). Tap one to open it, even while it moves. Touch, hover or drag to pause it and scroll by hand; it carries on a few seconds after you let go.
- Prices are about 15 minutes delayed, in USD.
- Data comes from Yahoo Finance's unofficial public endpoint (it may change) and the Bank of England database.
- Served live by the local service at `/api/markets`. Online (GitHub Pages) it uses the `data/markets.json` snapshot the build writes every 10 minutes.

## Customise
- **Sources:** edit `sources.json`. Each category has feeds with an optional `max`. Music has an `exclude` list (the country filter). `boost` raises stories about topics you care about. `big` decides what triggers a phone alert.
- **Release calendar:** edit `artists.json`. If the wrong artist gets matched, pin it as `{"name": "...", "mbid": "..."}` using the ID from musicbrainz.org.

## On your Mac (no API key needed)
```sh
npm install
./scripts/install-mac.sh          # starts at login; remove with --uninstall
```
- Serves the app at **http://localhost:5173** and refreshes every 10 minutes.

### My News.app (built-in browser)
```sh
./scripts/make-app.sh             # builds ~/Applications/My News.app; drag it to the Dock
```
- The feed is on the left. Stories open in a browser panel on the right, which you can resize by dragging the divider.
- The search box at the top right (left of ↻) searches Google News; results open in the panel. On iPhone they open in Safari.
- The panel has back/forward/reload, an address bar (⌘L; type a URL or a search) and ☆ to save the story.
- ✕ or Esc closes the panel.
- Ads and trackers are blocked in the panel (`mac/blocklist.json`).
- Stories you've opened fade in the list.
- Rebuild after changing `mac/Feed.swift` or the blocklist.
- "Why it matters" notes are written by the `claude` CLI using your Claude plan login. Only this repo's settings load, so your own hooks, plugins and MCP servers aren't triggered.
- Big stories show up as macOS notifications.
- Log: `~/Library/Logs/news-app.log`

## Run once by hand
```sh
npm install
npm run build          # fetch everything (~2 min, MusicBrainz is slow)
npm run serve          # http://localhost:5173
```

## Later: put it online for your iPhone

### 1. GitHub (hosting + scheduled updates)
1. Create a free account and a new **public** repo called `news-app`. Free Pages needs a public repo. It only holds the code and public headlines; your bookmarks live in Cloudflare.
2. Push this folder:
   `git remote add origin https://github.com/<you>/news-app.git && git push -u origin main`
3. Go to Repo → **Settings → Pages → Source: GitHub Actions**.
4. Go to Repo → **Settings → Secrets and variables → Actions** and add:
   - `ANTHROPIC_API_KEY`: from console.anthropic.com. Expect roughly 10–30p a month.
   - `NTFY_TOPIC`: a long random name, e.g. the output of `openssl rand -hex 12`. Anyone who knows it can read your alerts.
5. Go to **Actions → Update news → Run workflow**. Your site will be at `https://<you>.github.io/news-app/`.

### 2. Cloudflare (bookmark sync between Mac and iPhone)
```sh
cd worker
npx wrangler login
npx wrangler kv namespace create BOOKMARKS   # paste the id into wrangler.toml
# set ALLOWED_ORIGINS in wrangler.toml to https://<you>.github.io
npx wrangler secret put TOKEN                # make one up: openssl rand -hex 24
npx wrangler deploy                          # prints https://news-sync.<you>.workers.dev
```
In the app, tap **Settings**, then enter the Worker URL and token. Do this on each device.

### 3. Phone alerts
Install **ntfy** from the App Store, tap **+**, and subscribe to your `NTFY_TOPIC`.

To check alerts reach you: on GitHub go to **Actions → Update news → Run workflow**, tick **Only send a test notification** and run it. On your Mac, `npm run notify:test` sends a test too.

### 4. Install the app
- **iPhone:** open the site in Safari → Share → **Add to Home Screen**.
- **Mac:** open it in Safari → File → **Add to Dock**.
