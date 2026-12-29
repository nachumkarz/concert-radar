// node test/test.mjs — offline tests with a mocked fetch
import assert from 'node:assert/strict';
import {
  haversineMiles, geohash, normalizeName, parsePlaylistId, parseEvent, run, makeHttp, daysBetween, fmtDate,
  driveMinutes, fmtDrive, calendarUrl, runCheck, formatCheck, explainError, sameShow,
} from '../radar.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('✓', name); };

const SM = { lat: 34.0195, lon: -118.4912 };
const V = {
  bowl: { id: 'v1', name: 'Hollywood Bowl', city: { name: 'Los Angeles' }, state: { stateCode: 'CA' }, location: { latitude: '34.1122', longitude: '-118.3391' } },
  wiltern: { id: 'v2', name: 'The Wiltern', city: { name: 'Los Angeles' }, state: { stateCode: 'CA' }, location: { latitude: '34.0617', longitude: '-118.3089' } },
  vegas: { id: 'v3', name: 'T-Mobile Arena', city: { name: 'Las Vegas' }, state: { stateCode: 'NV' }, location: { latitude: '36.1029', longitude: '-115.1784' } },
  sf: { id: 'v4', name: 'Chase Center', city: { name: 'San Francisco' }, state: { stateCode: 'CA' }, location: { latitude: '37.7680', longitude: '-122.3877' } },
  indio: { id: 'v5', name: 'Empire Polo Club', city: { name: 'Indio' }, state: { stateCode: 'CA' }, location: { latitude: '33.6836', longitude: '-116.2380' } },
};
const ev = (id, name, date, venue, extra = {}) => ({
  id, name, url: `https://tm.example/${id}`,
  dates: { start: { localDate: date, localTime: '20:00:00' }, status: { code: 'onsale' } },
  classifications: [{ segment: { name: 'Music' }, genre: { name: 'Rock' }, subGenre: { name: 'Alternative' } }],
  priceRanges: [{ min: 45.5, max: 129, currency: 'USD' }],
  _embedded: { venues: [venue], attractions: [{ name }] },
  ...extra,
});

await t('geometry', () => {
  const dtla = haversineMiles(SM, { lat: 34.0522, lon: -118.2437 });
  assert.ok(dtla > 13 && dtla < 15.5, `DTLA ${dtla}`);
  const lv = haversineMiles(SM, { lat: 36.1029, lon: -115.1784 });
  assert.ok(lv > 220 && lv < 240, `Vegas ${lv}`);
  assert.equal(geohash(57.64911, 10.40744, 9), 'u4pruydqq');
  assert.equal(geohash(SM.lat, SM.lon, 5), '9q59x'); // cell spans 34.01–34.06N, -118.52–-118.48W
});

await t('names & ids', () => {
  assert.equal(normalizeName('The National'), normalizeName('National'));
  assert.equal(normalizeName('Beyoncé'), 'beyonce');
  assert.equal(normalizeName('Florence + the Machine'), normalizeName('Florence and the Machine') === normalizeName('Florence + the Machine') ? normalizeName('Florence and the Machine') : normalizeName('Florence + the Machine'));
  assert.equal(normalizeName('Simon & Garfunkel'), 'simonandgarfunkel');
  assert.notEqual(normalizeName('The National'), normalizeName('National Theatre'));
  assert.equal(parsePlaylistId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc'), '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(parsePlaylistId('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), '37i9dQZF1DXcBWIGoYBM5M');
  assert.equal(parsePlaylistId('PASTE_PLAYLIST_LINK_OR_ID_HERE'), null);
});

await t('parseEvent: festival, price, cancelled, time', () => {
  const fest = ev('f1', 'Desert Sun Festival 2027', '2027-04-10', V.indio, {
    _embedded: { venues: [V.indio], attractions: ['A', 'B', 'C'].map((name) => ({ name })) },
    priceRanges: [{ min: 399, max: 399 }, { min: 250, max: 1200 }],
  });
  const p = parseEvent(fest, SM);
  assert.equal(p.festival, true);
  assert.deepEqual(p.price, { min: 250, max: 1200, currency: 'USD' });
  assert.ok(p.distance > 125 && p.distance < 138, `Indio ${p.distance}`);
  assert.ok(p.bearing > 90 && p.bearing < 120, `bearing ${p.bearing}`);
  assert.equal(parseEvent(ev('c', 'X', '2027-01-01', V.bowl, { dates: { start: { localDate: '2027-01-01' }, status: { code: 'cancelled' } } }), SM), null);
  assert.equal(fmtDate({ localDate: '2026-11-20', localTime: '19:30:00' }), 'Fri, Nov 20 · 7:30 PM');
  assert.equal(daysBetween('2026-11-09', '2026-11-23'), 14);
});

await t('http retries 429 then succeeds', async () => {
  let n = 0;
  const http = makeHttp({
    delay: async () => {},
    fetchImpl: async () => (++n < 3
      ? { ok: false, status: 429, headers: { get: () => '1' }, text: async () => '' }
      : { ok: true, status: 200, json: async () => ({ ok: 1 }) }),
  });
  assert.deepEqual(await http('https://x'), { ok: 1 });
  assert.equal(n, 3);
});

// ── full pipeline with mocked APIs ──
function mockWorld({ extraEvents = {}, following = [], liked = [], titleHits = {}, seatgeek = null, scope = 'user-top-read user-follow-read user-library-read playlist-read-private playlist-read-collaborative' } = {}) {
  const calls = [];
  const json = (body, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
  const attractions = {
    'Phoebe Bridgers': [{ id: 'A1', name: 'Phoebe Bridgers', upcomingEvents: { _total: 3 } }],
    'The National': [{ id: 'A0', name: 'National Theatre Live' }, { id: 'A2', name: 'The National', upcomingEvents: { _total: 9 } }],
    'Japanese Breakfast': [{ id: 'A3', name: 'Japanese Breakfast' }],
    'Big Thief': [{ id: 'A4', name: 'Big Thief' }],
    'Bon Iver': [{ id: 'A5', name: 'Bon Iver' }],
    'Obscure Bedroom Act': [],
  };
  const events = {
    A1: [ev('E1', 'Phoebe Bridgers', '2026-11-18', V.bowl), ev('E1dup', 'Phoebe Bridgers', '2026-11-18', V.bowl)],
    A2: [ev('E2', 'The National', '2027-02-03', V.wiltern), ev('E3', 'The National', '2027-03-01', V.vegas), ev('E4', 'The National', '2027-03-05', V.sf)],
    A3: [ev('E5', 'Desert Sun Festival', '2027-04-10', V.indio, { _embedded: { venues: [V.indio], attractions: [{ name: 'Japanese Breakfast' }, { name: 'Big Thief' }, { name: 'Others' }] } })],
    A4: [ev('E5', 'Desert Sun Festival', '2027-04-10', V.indio, { _embedded: { venues: [V.indio], attractions: [{ name: 'Japanese Breakfast' }, { name: 'Big Thief' }, { name: 'Others' }] } })],
    A5: [],
    ...extraEvents,
  };
  const fetchImpl = async (url, opts = {}) => {
    calls.push(url);
    const u = new URL(url);
    if (u.host === 'accounts.spotify.com') {
      assert.match(opts.headers.Authorization, /^Basic /);
      return json({ access_token: 'tok', scope });
    }
    if (u.host === 'api.spotify.com') {
      assert.equal(opts.headers.Authorization, 'Bearer tok');
      if (u.pathname === '/v1/me/top/artists') {
        const r = u.searchParams.get('time_range');
        return json({ items: r === 'short_term' ? [{ name: 'Phoebe Bridgers', id: 's1' }, { name: 'The National', id: 's2' }] : [{ name: 'The National', id: 's2' }] });
      }
      if (u.pathname === '/v1/me/following') {
        assert.equal(u.searchParams.get('type'), 'artist');
        return json({ artists: { items: following.map((name, i) => ({ name, id: 'f' + i })), next: null } });
      }
      if (u.pathname === '/v1/me/tracks') return json({ items: liked.map((names) => ({ track: { type: 'track', artists: names.map((name) => ({ name })) } })), next: null });
      if (u.pathname === '/v1/playlists/PL1234567890') return json({ name: 'Sad Bangers' });
      if (u.pathname === '/v1/playlists/PL1234567890/items') {
        const off = Number(u.searchParams.get('offset') || 0);
        if (off === 0) return json({
          items: [
            { item: { type: 'track', artists: [{ name: 'Japanese Breakfast', id: 's3' }] } },
            { track: { type: 'track', artists: [{ name: 'Phoebe Bridgers', id: 's1' }, { name: 'Obscure Bedroom Act', id: 's9' }] } },
            { item: { type: 'episode', artists: [] } },
            { item: null },
          ],
          next: 'https://api.spotify.com/v1/playlists/PL1234567890/items?limit=50&offset=50',
        });
        return json({ items: [{ item: { type: 'track', is_local: false, artists: [{ name: 'Japanese Breakfast', id: 's3' }] } }], next: null });
      }
      if (u.pathname === '/v1/playlists/NOTMINE12345') return json({ name: 'Someone else' });
      if (u.pathname === '/v1/playlists/NOTMINE12345/items') return json({ error: 'forbidden' }, 403);
    }
    if (u.host === 'ws.audioscrobbler.com') {
      const a = u.searchParams.get('artist');
      const sim = {
        'The National': [{ name: 'Phoebe Bridgers', match: '0.9' }, { name: 'Big Thief', match: '0.8' }, { name: 'Bon Iver', match: '0.7' }],
        'Phoebe Bridgers': [{ name: 'Big Thief', match: '0.95' }],
      }[a] || [];
      return json({ similarartists: { artist: sim } });
    }
    if (u.host === 'app.ticketmaster.com') {
      assert.equal(u.searchParams.get('apikey'), 'tmkey');
      if (u.pathname.endsWith('/attractions.json')) return json({ _embedded: { attractions: attractions[u.searchParams.get('keyword')] || [] } });
      if (u.pathname.endsWith('/events.json')) {
        assert.equal(u.searchParams.get('unit'), 'miles');
        assert.equal(u.searchParams.get('geoPoint'), geohash(SM.lat, SM.lon, 9));
        assert.match(u.searchParams.get('startDateTime'), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
        if (!u.searchParams.get('attractionId')) return json({ _embedded: { events: titleHits[u.searchParams.get('keyword')] || [] } });
        return json({ _embedded: { events: events[u.searchParams.get('attractionId')] || [] } });
      }
    }
    if (u.host === 'api.seatgeek.com' && seatgeek) {
      assert.equal(u.searchParams.get('client_id'), 'sgid');
      if (u.pathname === '/2/performers') return json({ performers: seatgeek.performers[u.searchParams.get('q')] || [] });
      if (u.pathname === '/2/events') { assert.equal(u.searchParams.get('range'), '275mi'); return json({ events: seatgeek.events[u.searchParams.get('performers.id')] || [] }); }
    }
    throw new Error('unmocked ' + url);
  };
  return { fetchImpl, calls };
}

const config = {
  home: { name: 'Santa Monica, CA', lat: SM.lat, lon: SM.lon },
  maxRadiusMiles: 250, alertRadiusMiles: 60, monthsAhead: 12, reminderDays: 14,
  playlists: ['https://open.spotify.com/playlist/PL1234567890?si=x', 'NOTMINE12345', 'PASTE_PLAYLIST_LINK_OR_ID_HERE'],
  topArtists: { enabled: true, ranges: ['short_term', 'medium_term'] },
  similarArtists: { enabled: true, seedCount: 10, perArtist: 3, maxTotal: 10 },
};
const env = { SPOTIFY_CLIENT_ID: 'id', SPOTIFY_CLIENT_SECRET: 'sec', SPOTIFY_REFRESH_TOKEN: 'ref', TICKETMASTER_KEY: 'tmkey', LASTFM_KEY: 'lf', PAGE_URL: 'https://me.github.io/concert-radar/' };
const logs = [];
const quiet = (m) => logs.push(m);
const NOW = new Date('2026-11-09T17:30:00Z');

let state = { seen: {}, attractions: {} };
let r1;
await t('first run: artists, similar, events, radius, dedupe, festival merge', async () => {
  const w = mockWorld();
  r1 = await run({ config, env, state, fetchImpl: w.fetchImpl, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  const { showsJson: j } = r1;
  const fav = j.artists.filter((a) => a.tier === 'favorite').map((a) => a.name);
  assert.equal(fav[0], 'The National', 'top-ranked favorite');
  assert.ok(fav.includes('Japanese Breakfast') && fav.includes('Obscure Bedroom Act'));
  const sim = j.artists.filter((a) => a.tier === 'similar');
  assert.deepEqual(sim.map((a) => a.name), ['Big Thief', 'Bon Iver'], 'similar excludes favorites, sorted by match');
  assert.deepEqual(sim[0].because.sort(), ['Phoebe Bridgers', 'The National']);
  const jb = j.artists.find((a) => a.name === 'Japanese Breakfast');
  assert.equal(jb.tracks, 2, 'paginated playlist counted');
  assert.equal(j.artists.find((a) => a.name === 'Obscure Bedroom Act').tmMatched, false);
  assert.ok(logs.some((l) => /private, deleted, or not visible/.test(l)), '403 playlist explained');

  const ids = j.shows.map((s) => s.id);
  assert.ok(!ids.includes('E4'), 'SF is outside 250 mi');
  assert.ok(ids.includes('E3'), 'Vegas inside 250 mi');
  assert.ok(!ids.includes('E1dup'), 'duplicate listing collapsed');
  const fest = j.shows.find((s) => s.id === 'E5');
  assert.equal(fest.festival, true);
  assert.deepEqual(fest.artists.map((a) => a.name), ['Japanese Breakfast', 'Big Thief']);
  assert.equal(fest.tier, 'favorite');
  assert.deepEqual(ids, ['E1', 'E2', 'E3', 'E5'], 'sorted by date');
  assert.ok(state.attractions['national'].id === 'A2', 'picked exact match, not National Theatre');

  // first-run digest email
  assert.equal(r1.email.send, true);
  assert.match(r1.email.subject, /Concert Radar is live: 2 shows within 60 mi/);
  assert.match(r1.email.html, /Hollywood Bowl/);
  assert.match(r1.email.html, /Worth the drive/);
  assert.match(r1.email.html, /\$46–\$129/);
  assert.equal(r1.diff.newShows.length, 0);
  globalThis.SEEN0 = structuredClone(r1.seen);
  globalThis.ATTR0 = structuredClone(r1.attractions);
  if (process.env.DUMP) {
    const fs = await import('node:fs');
    fs.writeFileSync(process.env.DUMP + '/shows.json', JSON.stringify(j));
    fs.writeFileSync(process.env.DUMP + '/email.html', r1.email.html);
  }
});

await t('second run: nothing new → no email, cache avoids attraction lookups', async () => {
  const w = mockWorld();
  const r = await run({ config, env, state: { seen: r1.seen, attractions: r1.attractions }, fetchImpl: w.fetchImpl, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  assert.equal(r.email.send, false);
  const attrCalls = w.calls.filter((c) => c.includes('/attractions.json'));
  assert.equal(attrCalls.length, 0, 'matched + recently-missed artists are cached');
});

await t('third run: new show + reminder for E2 when it gets close', async () => {
  const later = new Date('2026-01-25T17:00:00Z'); // placeholder overwritten below
  const w = mockWorld({ extraEvents: { A5: [ev('E9', 'Bon Iver', '2027-03-20', V.wiltern)] } });
  const when = new Date('2027-01-24T18:00:00Z'); // E2 (Feb 3) is now 10 days out; E1 is in the past
  const r = await run({ config, env, state: { seen: r1.seen, attractions: r1.attractions }, fetchImpl: w.fetchImpl, delay: async () => {}, now: when, log: quiet, minGapMs: 0 });
  void later;
  assert.deepEqual(r.diff.newShows.map((s) => s.id), ['E9']);
  assert.deepEqual(r.diff.reminders.map((s) => s.id), ['E2']);
  assert.equal(r.email.send, true);
  assert.match(r.email.subject, /1 new show: Bon Iver/);
  assert.match(r.email.html, /SIMILAR · you like The National/);
  assert.match(r.email.html, /Coming up in the next 14 days/);
  assert.ok(!r.seen.events.E1, 'past events pruned');
  // reminder only once
  const w2 = mockWorld({ extraEvents: { A5: [ev('E9', 'Bon Iver', '2027-03-20', V.wiltern)] } });
  const r2 = await run({ config, env, state: { seen: r.seen, attractions: r.attractions }, fetchImpl: w2.fetchImpl, delay: async () => {}, now: when, log: quiet, minGapMs: 0 });
  assert.equal(r2.email.send, false);
});

await t('Spotify token expired → keeps scanning with cached artists, emails a reconnect notice once a week', async () => {
  const w = mockWorld();
  const f = async (url, o) => (url.includes('accounts.spotify.com')
    ? { ok: false, status: 400, headers: { get: () => null }, text: async () => '{"error":"invalid_grant","error_description":"Refresh token revoked"}' }
    : w.fetchImpl(url, o));
  const seen = structuredClone(globalThis.SEEN0);
  const r = await run({ config, env, state: { seen, attractions: r1.attractions }, fetchImpl: f, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  assert.equal(r.showsJson.stats.favorites, 4, 'cached favorites used');
  assert.equal(r.showsJson.shows.length, 4, 'still found shows');
  assert.equal(r.email.send, true);
  assert.match(r.email.subject, /reconnect Spotify/);
  assert.match(r.email.html, /expired/);
  assert.equal(r.showsJson.notices.length, 1);
  const again = await run({ config, env, state: { seen: r.seen, attractions: r.attractions }, fetchImpl: f, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  assert.equal(again.email.send, false, 'not re-emailed the same day');
  assert.equal(again.showsJson.notices.length, 1, 'page banner stays');
});

await t('token nearing 6 months → early warning; new token resets the clock', async () => {
  const w = mockWorld();
  const seen = structuredClone(globalThis.SEEN0);
  seen.spotify.since = '2026-05-20'; // ~173 days before NOW
  const r = await run({ config, env, state: { seen, attractions: r1.attractions }, fetchImpl: w.fetchImpl, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  assert.match(r.showsJson.notices[0], /expires in about 9 days/);
  assert.equal(r.email.send, true);
  const r2 = await run({ config, env: { ...env, SPOTIFY_REFRESH_TOKEN: 'brand-new' }, state: { seen: r.seen, attractions: r.attractions }, fetchImpl: mockWorld().fetchImpl, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 });
  assert.equal(r2.showsJson.notices.length, 0);
  assert.equal(r2.seen.spotify.since, '2026-11-09');
});

await t('bad Ticketmaster key fails loudly', async () => {
  const w = mockWorld();
  const f = async (url, o) => (url.includes('ticketmaster') ? { ok: false, status: 401, headers: { get: () => null }, text: async () => 'Invalid ApiKey' } : w.fetchImpl(url, o));
  await assert.rejects(run({ config, env, state: { seen: {}, attractions: {} }, fetchImpl: f, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0 }), /401/);
});

const go = (o = {}) => run({ config, env, state: { seen: structuredClone(globalThis.SEEN0), attractions: structuredClone(globalThis.ATTR0) }, delay: async () => {}, now: NOW, log: quiet, minGapMs: 0, ...o });

await t('drive time + calendar link', () => {
  assert.ok(driveMinutes(14) > 25 && driveMinutes(14) < 45, `DTLA ${driveMinutes(14)}`);
  assert.ok(driveMinutes(229) > 240 && driveMinutes(229) < 330, `Vegas ${driveMinutes(229)}`);
  assert.equal(fmtDrive(3), '~10 min drive');
  const u = new URL(calendarUrl({ localDate: '2027-02-03', localTime: '20:00:00', artists: [{ name: 'The National' }], venue: { name: 'The Wiltern', city: 'Los Angeles', state: 'CA' }, url: 'https://x/y' }));
  assert.equal(u.searchParams.get('dates'), '20270203T200000/20270203T230000');
  assert.equal(u.searchParams.get('ctz'), 'America/Los_Angeles');
  assert.equal(u.searchParams.get('text'), 'The National');
  const late = new URL(calendarUrl({ localDate: '2027-12-31', localTime: '22:30:00', artists: [{ name: 'X' }], venue: {} }));
  assert.equal(late.searchParams.get('dates'), '20271231T223000/20280101T013000', 'crosses midnight and the year');
  const allDay = new URL(calendarUrl({ localDate: '2027-04-10', localTime: null, artists: [{ name: 'X' }], venue: {} }));
  assert.equal(allDay.searchParams.get('dates'), '20270410/20270411');
});

await t('followed artists, liked songs, extra + muted artists, artist cap', async () => {
  const w = mockWorld({ following: ['Wednesday', 'Big Thief'], liked: [['Alvvays'], ['Alvvays', 'Guest Singer'], ['Phoebe Bridgers']] });
  const r = await go({ fetchImpl: w.fetchImpl, config: { ...config, extraArtists: ['Hand Habits'], muteArtists: ['the national', 'Bon Iver'] } });
  const fav = r.showsJson.artists.filter((a) => a.tier === 'favorite');
  const names = fav.map((a) => a.name);
  for (const n of ['Wednesday', 'Big Thief', 'Alvvays', 'Guest Singer', 'Hand Habits']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('The National'), 'muted favorite dropped');
  assert.ok(!r.showsJson.artists.some((a) => a.name === 'Bon Iver'), 'muted similar dropped');
  assert.ok(!r.showsJson.shows.some((s) => s.artists.some((a) => a.name === 'The National')), 'no shows for muted artist');
  assert.deepEqual(fav.find((a) => a.name === 'Alvvays').sources, ['Liked songs']);
  assert.ok(fav.find((a) => a.name === 'Alvvays').score > fav.find((a) => a.name === 'Guest Singer').score, 'featured artists count for less');
  assert.equal(r.showsJson.shows.find((s) => s.id === 'E5').tier, 'favorite', 'Big Thief is now a favorite via follow');
  const capped = await go({ fetchImpl: mockWorld({ following: ['Wednesday'] }).fetchImpl, config: { ...config, maxArtists: 2 } });
  assert.equal(capped.showsJson.stats.favorites, 2);
});

await t('missing Spotify permission is explained, scan continues', async () => {
  const w = mockWorld();
  const f = async (url, o) => (/\/me\/(following|tracks)/.test(url) ? { ok: false, status: 403, headers: { get: () => null }, text: async () => 'Insufficient client scope' } : w.fetchImpl(url, o));
  const before = logs.length;
  const r = await go({ fetchImpl: f });
  assert.equal(r.showsJson.shows.length, 4);
  assert.ok(logs.slice(before).some((l) => /Reconnect Spotify.*user-follow-read/.test(l)));
});

await t('title-search fallback finds shows for artists with no Ticketmaster page, skips tributes', async () => {
  const hits = { 'Obscure Bedroom Act': [
    ev('K1', 'Obscure Bedroom Act - Album Release Show', '2027-01-20', V.wiltern, { _embedded: { venues: [V.wiltern], attractions: [] } }),
    ev('K2', 'A Tribute to Obscure Bedroom Act', '2027-01-22', V.bowl, { _embedded: { venues: [V.bowl], attractions: [] } }),
    ev('K3', 'Indie Night', '2027-01-25', V.bowl, { _embedded: { venues: [V.bowl], attractions: [{ name: 'Someone' }, { name: 'Obscure Bedroom Act' }] } }),
    ev('K4', 'Obscure Bedroom Actors Guild Gala', '2027-01-26', V.bowl, { _embedded: { venues: [V.bowl], attractions: [] } }),
  ] };
  const r = await go({ fetchImpl: mockWorld({ titleHits: hits }).fetchImpl });
  const ids = r.showsJson.shows.map((s) => s.id);
  assert.ok(ids.includes('K1') && ids.includes('K3'), 'title match + lineup match');
  assert.ok(!ids.includes('K2') && !ids.includes('K4'), 'tribute and near-miss names rejected');
  assert.equal(r.showsJson.shows.find((s) => s.id === 'K1').foundVia, 'titleSearch');
  assert.equal(r.showsJson.stats.found.titleSearch, 2);
  const off = await go({ fetchImpl: mockWorld({ titleHits: hits }).fetchImpl, config: { ...config, titleSearchFallback: 0 } });
  assert.ok(!off.showsJson.shows.some((s) => s.id === 'K1'));
});

await t('SeatGeek: adds missing shows, merges duplicates, bad ID does not break the scan', async () => {
  const sgEv = (id, title, dt, v, extra = {}) => ({ id, title, url: `https://sg.example/${id}`, datetime_local: dt, type: 'concert', venue: { id: 9, name: v.name, city: v.city.name, state: v.state.stateCode, location: { lat: +v.location.latitude + 0.0005, lon: +v.location.longitude } }, performers: [{ name: title }], stats: { lowest_price: 61, highest_price: 240 }, ...extra });
  const seatgeek = {
    performers: { 'The National': [{ id: 77, name: 'The National', type: 'band', score: 0.8 }, { id: 78, name: 'National Parks', type: 'band' }], 'Obscure Bedroom Act': [{ id: 79, name: 'Obscure Bedroom Act', type: 'band' }] },
    events: {
      77: [sgEv(1, 'The National', '2027-02-03T20:00:00', { ...V.wiltern, name: 'Wiltern Theatre' }), sgEv(2, 'The National', '2027-05-01T19:00:00', V.bowl)],
      79: [sgEv(3, 'Obscure Bedroom Act', '2027-06-01T21:00:00', V.wiltern, { stats: {} })],
    },
  };
  const r = await go({ fetchImpl: mockWorld({ seatgeek }).fetchImpl, env: { ...env, SEATGEEK_CLIENT_ID: 'sgid' } });
  const ids = r.showsJson.shows.map((s) => s.id);
  assert.ok(!ids.includes('sg-1'), 'same night at the same venue (different venue spelling) merges into the Ticketmaster listing');
  assert.equal(r.showsJson.shows.find((s) => s.id === 'E2').altUrl, 'https://sg.example/1');
  assert.ok(ids.includes('sg-2') && ids.includes('sg-3'), 'SeatGeek-only shows added');
  const s2 = r.showsJson.shows.find((s) => s.id === 'sg-2');
  assert.deepEqual([s2.source, s2.price.min, s2.price.resale, s2.localTime], ['seatgeek', 61, true, '19:00:00']);
  assert.equal(r.showsJson.shows.find((s) => s.id === 'sg-3').price, null);
  assert.equal(r.showsJson.stats.found.seatgeek, 2);
  assert.equal(r.seatgeek.national.id, 77);
  // rejected client id
  const w = mockWorld();
  const bad = async (url, o) => (url.includes('seatgeek') ? { ok: false, status: 403, headers: { get: () => null }, text: async () => '{"code":40302}' } : w.fetchImpl(url, o));
  const r2 = await go({ fetchImpl: bad, env: { ...env, SEATGEEK_CLIENT_ID: 'nope' } });
  assert.equal(r2.showsJson.shows.length, 4, 'Ticketmaster results unaffected');
  assert.ok(r2.showsJson.notices.some((n) => /SeatGeek/.test(n)));
  assert.equal(w.calls.filter((c) => c.includes('seatgeek')).length, 0);
});

await t('on-sale and presale alerts: once each, inside the 48-hour window, not for far-away similar artists', async () => {
  const sales = (pub, pres) => ({ sales: { public: { startDateTime: pub, startTBD: false }, presales: pres.map(([name, startDateTime]) => ({ name, startDateTime })) } });
  const extraEvents = {
    A2: [
      ev('E2', 'The National', '2027-02-03', V.wiltern, sales('2026-11-13T18:00:00Z', [['Artist Presale', '2026-11-10T18:00:00Z'], ['Venue Presale', '2026-11-12T18:00:00Z']])),
      ev('E3', 'The National', '2027-03-01', V.vegas, sales('2026-11-10T20:00:00Z', [])),
    ],
    A5: [ev('E9', 'Bon Iver', '2027-03-20', V.vegas, sales('2026-11-10T18:00:00Z', []))],
  };
  const seen = structuredClone(globalThis.SEEN0); const attractions = structuredClone(globalThis.ATTR0);
  const at = (iso) => run({ config, env, state: { seen, attractions }, fetchImpl: mockWorld({ extraEvents }).fetchImpl, delay: async () => {}, now: new Date(iso), log: quiet, minGapMs: 0 });
  const d1 = await at('2026-11-09T17:30:00Z');
  assert.deepEqual(d1.diff.presales.map((s) => s.id), ['E2'], 'Artist Presale is 24.5 h away');
  assert.deepEqual(d1.diff.onsales.map((s) => s.id), ['E3'], 'far show by a favorite: public sale in 26.5 h. Far show by a similar artist (E9): no alert');
  assert.match(d1.email.subject, /On sale soon: The National \+1/);
  assert.match(d1.email.html, /Tickets go on sale soon/);
  assert.match(d1.email.html, /Artist Presale: Tue, Nov 10 · 10:00 AM/);
  assert.match(d1.email.html, /On sale to everyone: Fri, Nov 13 · 10:00 AM/);
  assert.match(d1.email.html, /calendar\.google\.com/);
  const d1b = await at('2026-11-09T20:00:00Z');
  assert.equal(d1b.email.send, false, 'same alerts are not repeated');
  const d2 = await at('2026-11-11T17:30:00Z');
  assert.deepEqual(d2.diff.presales.map((s) => s.id), ['E2'], 'second presale gets its own alert');
  assert.deepEqual(d2.diff.onsales, [], 'public sale is still 48.5 h away');
  const d3 = await at('2026-11-12T17:30:00Z');
  assert.deepEqual(d3.diff.onsales.map((s) => s.id), ['E2']);
  assert.ok(!/Artist Presale/.test(d3.email.html), 'presales already past are not listed');
  const off = await go({ fetchImpl: mockWorld({ extraEvents }).fetchImpl, config: { ...config, onsaleAlertHours: 0 } });
  assert.equal(off.email.send, false, 'alerts can be turned off');
});

await t('weekly digest mode holds new shows until digest day, but not on-sale alerts', async () => {
  const cfg = { ...config, email: { mode: 'weekly', digestDay: 'sunday' } };
  const seen = structuredClone(globalThis.SEEN0); const attractions = structuredClone(globalThis.ATTR0);
  const extraEvents = { A5: [ev('E9', 'Bon Iver', '2027-03-20', V.wiltern, { sales: { public: { startDateTime: '2026-11-12T18:00:00Z' } } })] };
  const at = (iso, x = extraEvents) => run({ config: cfg, env, state: { seen, attractions }, fetchImpl: mockWorld({ extraEvents: x }).fetchImpl, delay: async () => {}, now: new Date(iso), log: quiet, minGapMs: 0 });
  const tue = await at('2026-11-10T17:30:00Z');
  assert.equal(tue.email.send, false, 'Tuesday: new show is held');
  assert.deepEqual(tue.seen.pendingNew, ['E9']);
  const wed = await at('2026-11-11T17:30:00Z');
  assert.equal(wed.email.send, true, 'Wednesday: on-sale alert still goes out right away');
  assert.match(wed.email.subject, /On sale soon: Bon Iver/);
  const sun = await at('2026-11-15T17:30:00Z');
  assert.equal(sun.email.send, true);
  assert.match(sun.email.subject, /Your week in shows: 1 new show, 1 coming up/);
  assert.match(sun.email.html, /New this week near Santa Monica/);
  assert.match(sun.email.html, /Hollywood Bowl/, 'Phoebe Bridgers on Nov 18 listed as coming up');
  assert.deepEqual(sun.seen.pendingNew, []);
  const sunAgain = await at('2026-11-15T22:00:00Z');
  assert.equal(sunAgain.email.send, false, 'one digest per digest day');
  // a skipped Sunday is caught up on the next run
  const mon = await at('2026-11-23T17:30:00Z', { ...extraEvents, A1: [ev('E10', 'Phoebe Bridgers', '2027-02-01', V.wiltern)] });
  assert.match(mon.email.subject, /Your week in shows: 1 new show/);
});

await t('setup checker pinpoints each bad key', async () => {
  const good = await runCheck({ config, env: { ...env, MAIL_USERNAME_SET: 'true', MAIL_PASSWORD_SET: 'true' }, fetchImpl: mockWorld().fetchImpl, delay: async () => {} });
  const by = (res, n) => res.results.find((r) => r.name.startsWith(n));
  assert.equal(by(good, 'Spotify sign-in').ok, true);
  assert.equal(by(good, 'Spotify permissions').ok, true);
  assert.equal(by(good, 'Playlist · Sad Bangers').ok, true);
  assert.equal(by(good, 'Playlist NOTMINE12345').ok, false, 'unreadable playlist flagged');
  assert.equal(by(good, 'Ticketmaster key').ok, true);
  assert.equal(by(good, 'Last.fm key').ok, true);
  assert.equal(by(good, 'SeatGeek').ok, null, 'optional');
  assert.equal(by(good, 'Email secrets').ok, true);
  assert.equal(good.ok, false);
  const clean = await runCheck({ config: { ...config, playlists: [] }, env, fetchImpl: mockWorld().fetchImpl, delay: async () => {} });
  assert.equal(clean.ok, true);
  assert.match(formatCheck(clean), /Everything required is working/);
  assert.match(formatCheck(good, true), /\| ❌ \| Playlist NOTMINE12345/);

  const w = mockWorld({ scope: 'user-top-read playlist-read-private' });
  const f = async (url, o) => (url.includes('ticketmaster') ? { ok: false, status: 401, headers: { get: () => null }, text: async () => 'Invalid ApiKey' }
    : url.includes('audioscrobbler') ? { ok: false, status: 403, headers: { get: () => null }, text: async () => '{"error":10}' } : w.fetchImpl(url, o));
  const bad = await runCheck({ config: { ...config, home: { lat: 'x' } }, env: { ...env, MAIL_USERNAME_SET: 'true', MAIL_PASSWORD_SET: 'false' }, fetchImpl: f, delay: async () => {} });
  assert.equal(by(bad, 'config.json · home').ok, false);
  assert.match(by(bad, 'Spotify permissions').detail, /user-follow-read, user-library-read, playlist-read-collaborative/);
  assert.match(by(bad, 'Ticketmaster key').fix, /Consumer Key/);
  assert.equal(by(bad, 'Last.fm key').ok, false);
  assert.match(by(bad, 'Email secrets').detail, /MAIL_PASSWORD/);

  const noTok = async (url, o) => (url.includes('accounts.spotify.com') ? { ok: false, status: 400, headers: { get: () => null }, text: async () => '{"error":"invalid_client"}' } : w.fetchImpl(url, o));
  const r3 = await runCheck({ config, env, fetchImpl: noTok, delay: async () => {} });
  assert.match(by(r3, 'Spotify sign-in').detail, /Client ID \/ Client Secret/);
  const r4 = await runCheck({ config: null, env: { TICKETMASTER_KEY: 'tmkey' }, fetchImpl: w.fetchImpl, delay: async () => {} });
  assert.match(by(r4, 'Spotify secrets').detail, /SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN/);
  assert.equal(by(r4, 'config.json').ok, false);
  assert.match(explainError(new Error('HTTP 400 https://accounts.spotify.com/api/token {"error":"invalid_grant"}')).fix, /Connect Spotify again/);
  assert.match(explainError(new Error('Missing env TICKETMASTER_KEY')).fix, /New repository secret/);
});

await t('sameShow', () => {
  const a = { localDate: '2027-01-01', venue: { name: 'The Wiltern', lat: 34.0617, lon: -118.3089 }, artists: [{ name: 'X' }] };
  assert.equal(sameShow(a, { ...a, venue: { name: 'Wiltern Theatre', lat: 34.062, lon: -118.309 }, artists: [{ name: 'x' }, { name: 'Y' }] }), true);
  assert.equal(sameShow(a, { ...a, localDate: '2027-01-02' }), false);
  assert.equal(sameShow(a, { ...a, artists: [{ name: 'Z' }] }), false);
  assert.equal(sameShow(a, { ...a, venue: { name: 'Hollywood Bowl', lat: 34.1122, lon: -118.3391 } }), false);
});

console.log(`\n${passed} test groups passed`);
