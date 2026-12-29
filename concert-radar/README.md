# Concert Radar

Checks every morning for concerts by the artists in your Spotify, within driving distance of Santa Monica, and emails you. A web page shows everything on a radar dial with a real Southern California map behind it.

## What you get

**Emails when**
- a show is **announced** within your alert radius (default 60 mi)
- one of your own artists announces a show **farther out** (up to 250 mi: San Diego, Vegas, Indio, Santa Barbara)
- **tickets or a presale open within 48 hours** (one alert per sale)
- a nearby show is **14 days away** (once per show)
- something needs fixing: your Spotify connection is about to expire, or the daily scan broke (the email says what happened and how to fix it)

Every show in an email has a ticket link, an Add to calendar link, the distance, a rough drive time and the price range. Prefer one email a week? Set `"email": { "mode": "weekly", "digestDay": "sunday" }`. On-sale alerts still arrive right away, because they can't wait.

**The web page**
- **Radar:** drag the distance slider. Shows are plotted by direction and distance over the coastline. Filter by My artists, Similar, Festivals, New, On sale soon.
- **Calendar:** a month grid of the same shows. Tap a day.
- **Artists:** everyone being tracked and why. Tap an artist for all their shows, or to mute them.
- **Setup:** tests your keys, connects Spotify, builds your `config.json`, and lists the secrets to add.

**Where the data comes from**
- **Your artists:** Spotify top artists, artists you follow, Liked Songs, and the playlists you pick. More appearances means a higher rank.
- **Similar artists:** Last.fm (optional).
- **Shows:** Ticketmaster. For artists with no Ticketmaster artist page, the radar also searches event titles and lineups by name, and skips tribute nights.
- **SeatGeek (optional second source):** used only if you add a `SEATGEEK_CLIENT_ID`. SeatGeek currently makes you request API access, so treat this as a bonus. It has not been run against the live SeatGeek service; it was built from their published docs.

Everything runs free on GitHub: Actions runs the daily check, Pages hosts the page.

---

## Setup (about 20 minutes, one time)

### 1. Put this on GitHub
1. Create a **public** repo named `concert-radar` at github.com/new. Your keys stay private as secrets; only the show list and artist names are public.
2. Upload every file from this folder, keeping the `.github/workflows/` folder.
3. Settings → Pages → Deploy from a branch → `main` / `/docs` → Save.
   Your page is `https://YOUR-USERNAME.github.io/concert-radar/`.

### 2. Get the keys
- **Ticketmaster (free):** developer.ticketmaster.com → My Apps → copy the **Consumer Key**.
- **Last.fm (free, optional):** last.fm/api/account/create → copy the **API key**.
- **Spotify:** developer.spotify.com/dashboard → Create app. The account needs **Spotify Premium**. Redirect URI: your page address exactly, with the trailing slash. API: Web API. Copy the Client ID and Client Secret from Settings.
- **Gmail app password:** turn on 2-Step Verification, then myaccount.google.com/apppasswords → create one → copy the 16 characters.

### 3. Open your page → Setup tab
1. **Test your keys.** Paste the Ticketmaster (and Last.fm) key and tap Test.
2. **Connect Spotify.** Paste Client ID and Secret, tap Connect, approve. Tick the playlists to track.
3. **Build my config.** Choose your settings, tap Copy, and paste over `config.json` in your repo.
4. **Add your GitHub secrets.** The page lists each one with a Copy button for the values you entered.

| Secret | Required | Value |
|---|---|---|
| `SPOTIFY_CLIENT_ID` | yes | from your Spotify app |
| `SPOTIFY_CLIENT_SECRET` | yes | from your Spotify app |
| `SPOTIFY_REFRESH_TOKEN` | yes | from Connect Spotify |
| `TICKETMASTER_KEY` | yes | Consumer Key |
| `MAIL_USERNAME` | yes | your Gmail address |
| `MAIL_PASSWORD` | yes | the Gmail app password |
| `LASTFM_KEY` | no | turns on similar artists |
| `MAIL_TO` | no | only if alerts go to a different address |
| `SEATGEEK_CLIENT_ID` | no | adds SeatGeek |

### 4. Check, then run
1. Actions → Concert Radar → Run workflow → mode **check**. Open the run: the summary lists every key and setting with a green tick or a red cross and the exact fix.
2. When it's all green, Run workflow again in mode **scan**. You'll get a "Concert Radar is live" email and the page switches from demo data to your shows. After that it runs by itself every morning around 7 AM Pacific.

---

## Settings (`config.json`)

| Key | Default | What it does |
|---|---|---|
| `home` | Santa Monica | Center point for every distance |
| `maxRadiusMiles` | 250 | Farthest shows tracked, and the slider's maximum |
| `alertRadiusMiles` | 60 | New shows inside this always get emailed. Farther out, only your own artists do |
| `reminderDays` | 14 | When the "coming up" reminder is sent |
| `onsaleAlertHours` | 48 | How far ahead to warn about ticket sales. 0 turns it off |
| `email.mode` | `instant` | `instant` or `weekly` (with `digestDay`) |
| `playlists` | none | Spotify playlist links or IDs |
| `topArtists`, `followedArtists`, `likedSongs` | on | Which parts of your Spotify to read. `likedSongs.maxTracks` caps how many liked songs are read |
| `similarArtists` | on | `seedCount`, `perArtist`, `maxTotal` limit how many are added |
| `muteArtists` | `[]` | Names to ignore everywhere |
| `extraArtists` | `[]` | Artists to track that aren't in your Spotify |
| `maxArtists` | 400 | Tracks your top N artists by rank, which keeps the daily scan inside Ticketmaster's free limit |
| `titleSearchFallback` | 40 | How many artists without a Ticketmaster page get a title search each day |
| `monthsAhead` | 12 | How far ahead to look |

To change the time of day, edit the `cron` line in `.github/workflows/radar.yml` (it's in UTC).

## Good to know
- **Distances** are straight-line. **Drive times** are rough estimates with no traffic, not routing.
- **Reconnect Spotify every 6 months.** Spotify expires connections after 6 months. You get an email about 2 weeks before; if it lapses, the radar keeps scanning with your last-known artists. Repeat Setup step 2 and update `SPOTIFY_REFRESH_TOKEN`.
- **Playlists by other people** can be tracked if your account can see them. A private or deleted one is flagged by the check.
- **Muting on the page** hides an artist on that device right away. To stop the emails too, copy the config from the Setup tab (it includes your muted list).
- **Still missed:** shows sold only through DICE, Eventbrite or a venue's own box office.
- **Prices** appear only when the ticket seller publishes them. SeatGeek prices are resale "from" prices.
- **Testing:** `node test/test.mjs` runs the offline tests. `node radar.mjs check` runs the setup check on your own computer if the secrets are set as environment variables.
- Map outlines are from Natural Earth (public domain).
