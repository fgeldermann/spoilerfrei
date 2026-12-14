/* Spoilerfrei – Release 2 (1.–3. Liga, Daten: OpenLigaDB, Wappen: Wikipedia) */
(function () {
  'use strict';

  var VERSION = '0.2.0';
  var LEAGUES = { bl1: '1. Bundesliga', bl2: '2. Bundesliga', bl3: '3. Liga' };
  var LIVE_POLL_MS = 60 * 1000;
  var STALE_MS = 30 * 60 * 1000;
  var MATCH_LEN_MS = 3 * 60 * 60 * 1000; // danach gilt ein Spiel als beendet, auch wenn die Quelle es nicht meldet

  function seasonFor(d) { return d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1; }
  var SEASON = seasonFor(new Date());

  /* ---------- Speicher (lokal auf dem iPhone) ---------- */
  function load(key, fallback) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function save(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* voll oder gesperrt */ } }

  var S = load('sf-state', null) || {};
  S.league = S.league || 'bl1';
  S.revealed = S.revealed || {};
  S.locked = S.locked || {};
  S.seenUpTo = S.seenUpTo || {};
  S.apiBase = S.apiBase || 'https://api.openligadb.de';
  S.view = S.view || 'matches';
  S.showNames = S.showNames !== false;
  S.ratings = S.ratings !== false;      // „Lohnt sich das Spiel?“
  S.favs = S.favs || {};                // Lieblingsteams (voller Vereinsname) -> true
  S.unlocked = S.unlocked || {};        // Spiele von Lieblingsteams, die bewusst entsperrt wurden
  S.tableMode = S.tableMode || 'table'; // 'table' | 'scorers'
  function persist() { save('sf-state', S); }

  var data = {};      // league -> { fetchedAt, matches: [] }
  var viewGroup = {}; // league -> angezeigter Spieltag
  var lastError = null;
  var pollTimer = null;

  /* ---------- Daten ---------- */
  function slim(m) {
    var ht = null, ft = null;
    (m.matchResults || []).forEach(function (r) {
      if (r.resultTypeID === 1) ht = [r.pointsTeam1, r.pointsTeam2];
      if (r.resultTypeID === 2) ft = [r.pointsTeam1, r.pointsTeam2];
    });
    return {
      id: m.matchID,
      group: m.group ? m.group.groupOrderID : 0,
      groupName: m.group ? m.group.groupName : '',
      kickoff: Date.parse(m.matchDateTimeUTC),
      home: { name: m.team1.shortName || m.team1.teamName, full: m.team1.teamName, icon: m.team1.teamIconUrl || '', wd: m.team1.wikidataId || '' },
      away: { name: m.team2.shortName || m.team2.teamName, full: m.team2.teamName, icon: m.team2.teamIconUrl || '', wd: m.team2.wikidataId || '' },
      finished: !!m.matchIsFinished,
      ht: ht, ft: ft,
      goals: (m.goals || []).filter(function (g) { return g.scoreTeam1 != null && g.scoreTeam2 != null; })
        .map(function (g) { return [g.scoreTeam1, g.scoreTeam2, g.matchMinute, g.goalGetterName || '', !!g.isPenalty, !!g.isOwnGoal, !!g.isOvertime]; })
    };
  }

  function cacheKey(lg) { return 'sf-cache3-' + lg + '-' + SEASON; }

  /* ---------- Wappen aus Wikipedia (über die Wikidata-Kennung von OpenLigaDB) ---------- */
  var CREST_TTL = 7 * 24 * 3600 * 1000;
  var crests = load('sf-crests', {}); // wikidataId -> { src, at }
  var crestBusy = false;

  function pickLogo(claims) {
    var list = (claims && claims.P154) || [];
    if (!list.length) return '';
    var pref = list.filter(function (c) { return c.rank === 'preferred'; });
    var open = list.filter(function (c) { return !(c.qualifiers && c.qualifiers.P582); });
    var c = pref[0] || open[open.length - 1] || list[list.length - 1];
    var v = c.mainsnak && c.mainsnak.datavalue && c.mainsnak.datavalue.value;
    return v ? 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(v) + '?width=96' : '';
  }

  function loadCrests(matches) {
    if (crestBusy) return;
    var ids = {};
    matches.forEach(function (m) {
      [m.home, m.away].forEach(function (t) {
        var c = t.wd && crests[t.wd];
        if (t.wd && (!c || Date.now() - c.at > CREST_TTL)) ids[t.wd] = true;
      });
    });
    var list = Object.keys(ids).slice(0, 50);
    if (!list.length) return;
    crestBusy = true;
    var info = {};
    fetch('https://www.wikidata.org/w/api.php?action=wbgetentities&format=json&origin=*&props=claims%7Csitelinks&sitefilter=dewiki&ids=' + list.join('%7C'))
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var titles = [];
        list.forEach(function (q) {
          var e = j.entities && j.entities[q];
          if (!e) return;
          var title = e.sitelinks && e.sitelinks.dewiki && e.sitelinks.dewiki.title;
          info[q] = { logo: pickLogo(e.claims), title: title || '' };
          if (title) titles.push(title);
        });
        if (!titles.length) return {};
        return fetch('https://de.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=96&titles=' + encodeURIComponent(titles.join('|')))
          .then(function (r) { return r.json(); });
      })
      .then(function (w) {
        var thumbs = {}, q = (w && w.query) || {}, alias = {};
        (q.normalized || []).concat(q.redirects || []).forEach(function (n) { alias[n.to] = n.from; });
        Object.keys(q.pages || {}).forEach(function (k) {
          var p = q.pages[k];
          if (!p.thumbnail) return;
          thumbs[p.title] = p.thumbnail.source;
          var t = p.title;
          while (alias[t]) { t = alias[t]; thumbs[t] = p.thumbnail.source; }
        });
        list.forEach(function (id) {
          var i = info[id] || {};
          crests[id] = { src: thumbs[i.title] || i.logo || '', at: Date.now() };
        });
        save('sf-crests', crests);
        render();
      })
      .catch(function () { /* Wappen sind Beiwerk: bei Fehlern bleibt das Bild von OpenLigaDB */ })
      .then(function () { crestBusy = false; });
  }

  // Feste Wappen für Vereine, bei denen Wikidata/OpenLigaDB ein veraltetes Logo liefern.
  // Schlüssel: Vereinsname wie bei OpenLigaDB; Wert: Dateiname in der deutschen Wikipedia.
  var CREST_OVERRIDE = {
    'SV 07 Elversberg': 'SV Elversberg Logo 2021.svg',
    'SpVgg Greuther Fürth': 'SpVgg Greuther Fürth 2017.svg'
  };

  function crestSrc(t) {
    var f = CREST_OVERRIDE[t.full];
    if (f) return 'https://de.wikipedia.org/wiki/Spezial:Dateipfad/' + encodeURIComponent(f) + '?width=96';
    var c = t.wd && crests[t.wd];
    return (c && c.src) || t.icon;
  }

  function api(path) {
    var base = S.apiBase.replace(/\/+$/, '');
    return fetch(base + path, { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  function loadSeason(lg) {
    return api('/getmatchdata/' + lg + '/' + SEASON).then(function (list) {
      data[lg] = { fetchedAt: Date.now(), matches: list.map(slim) };
      save(cacheKey(lg), data[lg]);
      lastError = null;
    });
  }

  function loadGroup(lg, group) {
    return api('/getmatchdata/' + lg + '/' + SEASON + '/' + group).then(function (list) {
      var fresh = {};
      list.map(slim).forEach(function (m) { fresh[m.id] = m; });
      var d = data[lg];
      d.matches = d.matches.map(function (m) { return fresh[m.id] || m; });
      d.fetchedAt = Date.now();
      save(cacheKey(lg), d);
      lastError = null;
    });
  }

  /* ---------- Spiellogik ---------- */
  function started(m) { return Date.now() >= m.kickoff; }
  function ended(m) { return m.finished || Date.now() - m.kickoff > MATCH_LEN_MS; }
  function running(m) { return started(m) && !ended(m); }

  function score(m) {
    if (!started(m)) return null;
    if (m.finished && m.ft) return m.ft;
    if (m.goals.length) {
      var best = m.goals[0];
      m.goals.forEach(function (g) { if (g[0] + g[1] >= best[0] + best[1]) best = g; });
      return [best[0], best[1]];
    }
    if (m.ft) return m.ft;
    if (m.ht) return m.ht;
    return [0, 0];
  }

  function isFav(m) { return !!(S.favs[m.home.full] || S.favs[m.away.full]); }
  function isLocked(m) {
    if (S.locked[m.id]) return true;
    // Lieblingsteams: automatisch gesperrt, außer bewusst entsperrt oder in schon gesehenen Spieltagen
    return isFav(m) && !S.unlocked[m.id] && m.group > (S.seenUpTo[S.league] || 0);
  }

  /* Tore mit Seite (heim/auswärts), in Spielreihenfolge */
  function goalList(m) {
    var prev = [0, 0];
    return m.goals.slice().sort(function (a, b) { return (a[0] + a[1]) - (b[0] + b[1]); }).map(function (g) {
      var side = g[0] > prev[0] ? 'home' : 'away';
      prev = [g[0], g[1]];
      return { side: side, min: g[2], name: g[3], pen: g[4], og: g[5], s: [g[0], g[1]] };
    });
  }

  /* „Lohnt sich das Spiel?“ – 1 bis 3 Sterne, ohne das Ergebnis zu verraten */
  function rating(m) {
    if (!S.ratings || !ended(m) || isFav(m) || isLocked(m)) return 0;
    var fin = m.ft || score(m);
    if (!fin) return 0;
    var total = fin[0] + fin[1];
    if (total > 0 && !m.goals.length) return 0; // Torfolge fehlt: lieber nichts sagen
    var p = total === 0 ? 0 : total <= 2 ? 1 : total <= 4 ? 2 : 3;
    var late = 0, swings = 0;
    goalList(m).forEach(function (g) {
      if (g.min >= 75) late++;
      var before = g.side === 'home' ? [g.s[0] - 1, g.s[1]] : [g.s[0], g.s[1] - 1];
      if (before[0] === before[1] || g.s[0] === g.s[1]) swings++; // Führung oder Ausgleich
    });
    p += Math.min(late, 2) + Math.min(Math.max(swings - 1, 0), 2);
    if (Math.abs(fin[0] - fin[1]) <= 1) p += 1;
    return p <= 1 ? 1 : p <= 4 ? 2 : 3;
  }
  function starsHtml(n) {
    var t = ['', 'wenig Spannung', 'ordentlich', 'sehenswert'][n];
    return '<span class="stars" aria-label="Lohnt sich: ' + t + '" title="' + t + '">' + '★★★'.slice(0, n) + '<i>' + '★★★'.slice(n) + '</i></span>';
  }
  function isRevealed(m) {
    if (isLocked(m)) return false;
    return !!S.revealed[m.id] || m.group <= (S.seenUpTo[S.league] || 0);
  }

  function liveLabel(m) {
    if (m.finished) return 'Ende';
    if (!running(m)) return 'Ende';
    var e = Math.floor((Date.now() - m.kickoff) / 60000);
    if (e <= 45) return 'ca. ' + Math.max(1, e) + '′';
    if (e <= 62) return 'Halbzeit';
    return 'ca. ' + Math.min(90, e - 17) + '′';
  }

  function currentGroup(matches) {
    var cutoff = Date.now() - 3 * 24 * 3600 * 1000;
    var open = matches.filter(function (m) { return !ended(m) && m.kickoff > cutoff; })
      .sort(function (a, b) { return a.kickoff - b.kickoff; });
    if (open.length) return open[0].group;
    return matches.reduce(function (mx, m) { return Math.max(mx, m.group); }, 1);
  }

  function maxGroup(matches) { return matches.reduce(function (mx, m) { return Math.max(mx, m.group); }, 1); }

  /* ---------- Hilfen ---------- */
  var WD = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function hhmm(t) { var d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function dayLabel(t) { var d = new Date(t); return WD[d.getDay()] + ', ' + pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.'; }
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function $(id) { return document.getElementById(id); }

  var ICON = {
    eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
    unlock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/></svg>',
    warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l9.5 17h-19z"/><path d="M12 10v4M12 17.5v.5"/></svg>'
  };

  function teamHtml(t, side) {
    var src = crestSrc(t);
    var img = src ? '<span class="crest"><img src="' + esc(src) + '" alt="" loading="lazy" referrerpolicy="no-referrer"></span>' : '';
    return '<span class="team ' + side + (src ? '' : ' noimg') + '" title="' + esc(t.full) + '">' +
      img + '<span class="tn">' + esc(t.name) + '</span></span>';
  }

  /* ---------- Ansicht: Spiele ---------- */
  function renderMatches() {
    var el = $('view-matches');
    var d = data[S.league];
    if (!d) { el.innerHTML = errorBanner() + '<div class="empty">Daten werden geladen …</div>'; return; }
    var g = viewGroup[S.league];
    var list = d.matches.filter(function (m) { return m.group === g; }).sort(function (a, b) { return a.kickoff - b.kickoff || a.id - b.id; });

    var shown = 0, locked = 0;
    list.forEach(function (m) { if (isLocked(m)) locked++; else if (isRevealed(m) && started(m)) shown++; });
    $('dayName').textContent = list.length ? list[0].groupName : g + '. Spieltag';
    $('dayInfo').textContent = shown + ' von ' + list.length + ' aufgedeckt' + (locked ? ' · ' + locked + ' gesperrt' : '');
    $('prevDay').disabled = g <= 1;
    $('nextDay').disabled = g >= maxGroup(d.matches);

    var html = errorBanner();
    var lastDay = '';
    list.forEach(function (m) {
      var dl = dayLabel(m.kickoff);
      if (dl !== lastDay) { html += '<h2 class="dayhead">' + dl + '</h2>'; lastDay = dl; }
      var lockedM = isLocked(m), rev = isRevealed(m), sc = score(m), mid, small;
      if (lockedM) {
        mid = '<span class="pill locked">' + ICON.lock + 'gesperrt</span>';
        small = hhmm(m.kickoff);
      } else if (!started(m)) {
        mid = '<span class="pill none">– : –</span>';
        small = hhmm(m.kickoff);
      } else if (rev) {
        mid = '<button class="pill score" data-act="hide" data-id="' + m.id + '" aria-label="Ergebnis wieder verdecken">' + sc[0] + ' : ' + sc[1] + '</button>';
        small = liveLabel(m);
      } else {
        mid = '<button class="pill cover" data-act="reveal" data-id="' + m.id + '" aria-label="Ergebnis aufdecken">' + ICON.eye + 'zeigen</button>';
        var st = rating(m);
        small = st ? starsHtml(st) : hhmm(m.kickoff);
      }
      var goals = '';
      if (rev && !lockedM && m.goals.length) {
        var gl = goalList(m), col = { home: '', away: '' };
        gl.forEach(function (g) {
          col[g.side] += '<li><b>' + (g.min != null ? g.min + '′' : '') + '</b> ' + esc(g.name || 'Tor') +
            (g.pen ? ' <i>(E)</i>' : '') + (g.og ? ' <i>(ET)</i>' : '') + '</li>';
        });
        goals = '<div class="goals"><ul class="gh">' + col.home + '</ul><span></span><ul class="ga">' + col.away + '</ul><span></span></div>';
      }
      html += '<div class="match' + (isFav(m) ? ' fav' : '') + '"><div class="mrow">' + teamHtml(m.home, 'home') +
        '<div class="mid">' + mid + '<small>' + small + '</small></div>' +
        teamHtml(m.away, 'away') +
        '<button class="lockbtn' + (lockedM ? ' on' : '') + '" data-act="lock" data-id="' + m.id + '" aria-label="' + (lockedM ? 'Sperre aufheben' : 'Spiel sperren') + '">' + (lockedM ? ICON.lock : ICON.unlock) + '</button></div>' + goals + '</div>';
    });
    if (!list.length) html += '<div class="empty">Keine Spiele für diesen Spieltag.</div>';
    else html += '<div class="actions"><button class="btn primary" data-act="revealAll">Alle außer gesperrte zeigen</button><button class="btn secondary" data-act="hideAll">Verdecken</button></div>';
    el.innerHTML = html;
  }

  /* ---------- Ansicht: Tabelle ---------- */
  function zones(lg, pos, n) {
    if (lg === 'bl1') {
      if (pos <= 4) return 'var(--z-cl)';
      if (pos <= 6) return 'var(--z-eu)';
      if (pos === n - 2) return 'var(--z-rel)';
      if (pos > n - 2) return 'var(--z-down)';
    } else if (lg === 'bl2') {
      if (pos <= 2) return 'var(--z-up)';
      if (pos === 3 || pos === n - 2) return 'var(--z-rel)';
      if (pos > n - 2) return 'var(--z-down)';
    } else {
      if (pos <= 2) return 'var(--z-up)';
      if (pos === 3) return 'var(--z-rel)';
      if (pos > n - 4) return 'var(--z-down)';
    }
    return 'transparent';
  }

  function computeTable(matches) {
    var t = {};
    function row(team) {
      if (!t[team.full]) t[team.full] = { name: team.name, team: team, sp: 0, gf: 0, ga: 0, pts: 0 };
      return t[team.full];
    }
    var hiddenPlayed = 0, lockedPlayed = 0, liveCounted = 0;
    matches.forEach(function (m) {
      var a = row(m.home), b = row(m.away);
      if (!started(m)) return;
      if (isLocked(m)) { lockedPlayed++; return; }
      if (!isRevealed(m)) { hiddenPlayed++; return; }
      var s = score(m);
      if (!s) return;
      if (running(m)) liveCounted++;
      a.sp++; b.sp++;
      a.gf += s[0]; a.ga += s[1]; b.gf += s[1]; b.ga += s[0];
      if (s[0] > s[1]) a.pts += 3; else if (s[0] < s[1]) b.pts += 3; else { a.pts++; b.pts++; }
    });
    var rows = Object.keys(t).map(function (k) { return t[k]; });
    rows.sort(function (x, y) {
      return (y.pts - x.pts) || ((y.gf - y.ga) - (x.gf - x.ga)) || (y.gf - x.gf) || x.name.localeCompare(y.name, 'de');
    });
    return { rows: rows, hiddenPlayed: hiddenPlayed, lockedPlayed: lockedPlayed, liveCounted: liveCounted };
  }

  function computeScorers(matches) {
    var p = {};
    matches.forEach(function (m) {
      if (!started(m) || isLocked(m) || !isRevealed(m)) return;
      goalList(m).forEach(function (g) {
        if (g.og || !g.name) return;
        var team = g.side === 'home' ? m.home : m.away;
        var k = g.name + '|' + team.full;
        if (!p[k]) p[k] = { name: g.name, team: team, goals: 0, pens: 0 };
        p[k].goals++; if (g.pen) p[k].pens++;
      });
    });
    return Object.keys(p).map(function (k) { return p[k]; })
      .sort(function (a, b) { return (b.goals - a.goals) || (a.pens - b.pens) || a.name.localeCompare(b.name, 'de'); });
  }

  function crestHtml(t) {
    var src = crestSrc(t);
    return src ? '<span class="crest"><img src="' + esc(src) + '" alt="" loading="lazy" referrerpolicy="no-referrer"></span>' : '';
  }

  function renderScorers(d, note) {
    var list = computeScorers(d.matches).slice(0, 30);
    var html = '<div class="banner">' + ICON.lock + '<div><b>Torjäger aus aufgedeckten Spielen</b><span>' + note + '</span></div></div>';
    if (!list.length) return html + '<div class="empty">Noch keine Tore in aufgedeckten Spielen.</div>';
    html += '<div class="card"><div class="srow head"><span>Pl.</span><span>Spieler</span><span class="r">Tore</span></div>';
    var rank = 0, last = -1;
    list.forEach(function (x, i) {
      if (x.goals !== last) { rank = i + 1; last = x.goals; }
      html += '<div class="srow"><span class="muted">' + rank + '.</span><span class="sp">' + crestHtml(x.team) +
        '<span class="spn">' + esc(x.name) + '<small>' + esc(x.team.name) + '</small></span></span>' +
        '<span class="pts">' + x.goals + (x.pens ? ' <small>(' + x.pens + ' E)</small>' : '') + '</span></div>';
    });
    return html + '</div>';
  }

  function renderTable() {
    var el = $('view-table');
    var d = data[S.league];
    if (!d) { el.innerHTML = errorBanner() + '<div class="empty">Daten werden geladen …</div>'; return; }
    var r = computeTable(d.matches);
    var n = r.rows.length;
    var note;
    if (!r.hiddenPlayed && !r.lockedPlayed) note = 'Alle bisher angepfiffenen Spiele sind aufgedeckt.';
    else note = (r.hiddenPlayed ? r.hiddenPlayed + (r.hiddenPlayed === 1 ? ' angepfiffenes Spiel' : ' angepfiffene Spiele') + ' noch verdeckt' : '') +
      (r.hiddenPlayed && r.lockedPlayed ? ', ' : '') +
      (r.lockedPlayed ? r.lockedPlayed + ' gesperrt' : '') + ' – sie fließen nicht ein.';
    var seg = '<div class="seg" role="group" aria-label="Ansicht"><button data-tmode="table" class="' + (S.tableMode === 'table' ? 'on' : '') + '">Tabelle</button><button data-tmode="scorers" class="' + (S.tableMode === 'scorers' ? 'on' : '') + '">Torjäger</button></div>';
    if (S.tableMode === 'scorers') { el.innerHTML = errorBanner() + seg + renderScorers(d, note); return; }
    var title = r.liveCounted ? 'Live-Tabelle aus aufgedeckten Spielen' : 'Tabelle aus aufgedeckten Spielen';
    var html = errorBanner() + seg + '<div class="banner">' + ICON.lock + '<div><b>' + title + '</b><span>' + note + '</span></div></div>';
    html += '<div class="card"><div class="trow head"><span>Pl.</span><span>Verein</span><span class="r">Sp</span><span class="r">Tore</span><span class="r">Diff</span><span class="r">Pkt</span></div>';
    r.rows.forEach(function (x, i) {
      var diff = x.gf - x.ga;
      html += '<div class="trow"><span class="pos"><span class="dot" style="background:' + zones(S.league, i + 1, n) + '"></span>' + (i + 1) + '</span>' +
        '<span class="tn tcrest' + (crestSrc(x.team) ? '' : ' noimg') + '" title="' + esc(x.team.full) + '">' + (crestSrc(x.team) ? '<span class="crest"><img src="' + esc(crestSrc(x.team)) + '" alt="" loading="lazy" referrerpolicy="no-referrer"></span>' : '') + '<span>' + esc(x.name) + '</span></span><span class="r">' + x.sp + '</span><span class="r">' + x.gf + ':' + x.ga + '</span>' +
        '<span class="r">' + (diff > 0 ? '+' : '') + diff + '</span><span class="pts">' + x.pts + '</span></div>';
    });
    html += '</div>';
    html += S.league === 'bl1'
      ? '<div class="legend"><span><i class="dot" style="background:var(--z-cl)"></i>Champions League</span><span><i class="dot" style="background:var(--z-eu)"></i>Europa / Conference</span><span><i class="dot" style="background:var(--z-rel)"></i>Relegation</span><span><i class="dot" style="background:var(--z-down)"></i>Abstieg</span></div>'
      : '<div class="legend"><span><i class="dot" style="background:var(--z-up)"></i>Aufstieg</span><span><i class="dot" style="background:var(--z-rel)"></i>Relegation</span><span><i class="dot" style="background:var(--z-down)"></i>Abstieg</span></div>';
    el.innerHTML = html;
  }

  /* ---------- Ansicht: Einstellungen ---------- */
  function renderSettings() {
    var el = $('view-settings');
    var d = data[S.league];
    var mg = d ? maxGroup(d.matches) : 34;
    var seen = S.seenUpTo[S.league] || 0;
    var opts = '<option value="0"' + (seen === 0 ? ' selected' : '') + '>Keiner</option>';
    for (var i = 1; i <= mg; i++) opts += '<option value="' + i + '"' + (seen === i ? ' selected' : '') + '>bis ' + i + '. Spieltag</option>';
    el.innerHTML =
      '<div class="setting"><h2>Schon gesehen (' + LEAGUES[S.league] + ')</h2>' +
      '<p>Alle Spiele bis zu diesem Spieltag gelten als aufgedeckt. Gesperrte Spiele bleiben trotzdem verdeckt.</p>' +
      '<div class="row"><select id="seenSel" aria-label="Schon gesehen bis">' + opts + '</select></div></div>' +
      '<div class="setting"><h2>Darstellung</h2><p>Ohne Namen werden die Wappen größer angezeigt, in der Spielansicht und in der Tabelle.</p>' +
      '<label class="row toggle"><input id="namesChk" type="checkbox"' + (S.showNames ? ' checked' : '') + '><span>Vereinsnamen anzeigen</span></label></div>' +
      '<div class="setting"><h2>Lohnt sich das Spiel?</h2><p>Verdeckte, beendete Spiele bekommen 1 bis 3 Sterne – je mehr Tore, späte Treffer und Wendungen, desto mehr Sterne. Bei gesperrten Spielen und Lieblingsteams wird nie bewertet.</p>' +
      '<label class="row toggle"><input id="ratingsChk" type="checkbox"' + (S.ratings ? ' checked' : '') + '><span>Bewertung anzeigen</span></label></div>' +
      favsHtml(d) +
      '<div class="setting"><h2>Zurücksetzen</h2><p>Hebt alle Sperren auf und verdeckt alle einzeln aufgedeckten Spiele.</p>' +
      '<div class="row"><button class="btn secondary" data-act="reset">Alles zurücksetzen</button></div></div>' +
      '<div class="setting"><h2>Datenquelle</h2><p>Standard: https://api.openligadb.de. Nur ändern, wenn die App keine Daten laden kann.</p>' +
      '<div class="row"><input id="apiInput" type="url" inputmode="url" autocomplete="off" value="' + esc(S.apiBase) + '" aria-label="Adresse der Datenquelle"><button class="btn secondary" data-act="saveApi">Speichern</button></div>' +
      '<p>Datenstand: ' + (d ? dayLabel(d.fetchedAt) + ' ' + hhmm(d.fetchedAt) : '–') + '</p></div>' +
      '<p class="muted" style="font-size:12px;text-align:center">Spoilerfrei ' + VERSION + ' · Saison ' + SEASON + '/' + pad((SEASON + 1) % 100) + ' · Daten: OpenLigaDB · Wappen: Wikipedia</p>';
  }

  function favsHtml(d) {
    if (!d) return '';
    var seen = {}, teams = [];
    d.matches.forEach(function (m) { [m.home, m.away].forEach(function (t) { if (!seen[t.full]) { seen[t.full] = 1; teams.push(t); } }); });
    teams.sort(function (a, b) { return a.name.localeCompare(b.name, 'de'); });
    return '<div class="setting"><h2>Lieblingsteams (' + LEAGUES[S.league] + ')</h2><p>Spiele dieser Teams sind automatisch gesperrt, bis du sie über das Schloss entsperrst.</p><div class="favs">' +
      teams.map(function (t) {
        return '<label class="favitem"><input type="checkbox" data-fav="' + esc(t.full) + '"' + (S.favs[t.full] ? ' checked' : '') + '>' + crestHtml(t) + '<span>' + esc(t.name) + '</span></label>';
      }).join('') + '</div></div>';
  }

  function errorBanner() {
    if (!lastError) return '';
    var d = data[S.league];
    return '<div class="banner warn">' + ICON.warn + '<div><b>Keine Verbindung zur Datenquelle</b><span>' +
      (d ? 'Angezeigt wird der Stand von ' + hhmm(d.fetchedAt) + ' Uhr.' : 'Noch keine Daten gespeichert.') + ' (' + esc(lastError) + ')</span></div></div>';
  }

  function render() {
    document.body.classList.toggle('no-names', !S.showNames);
    document.querySelectorAll('.chip').forEach(function (b) { b.classList.toggle('active', b.dataset.league === S.league); });
    document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b.dataset.view === S.view); });
    ['matches', 'table', 'settings'].forEach(function (v) { $('view-' + v).hidden = v !== S.view; });
    $('title').textContent = { matches: 'Spiele', table: 'Tabelle', settings: 'Einstellungen' }[S.view];
    $('daynav').hidden = S.view !== 'matches';
    if (S.view === 'matches') renderMatches();
    if (S.view === 'table') renderTable();
    if (S.view === 'settings') renderSettings();
  }

  /* ---------- Aktionen ---------- */
  function findMatch(id) {
    var d = data[S.league];
    return d && d.matches.filter(function (m) { return m.id === id; })[0];
  }

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('button');
    if (!t) return;
    if (t.dataset.league) { S.league = t.dataset.league; persist(); ensureLeague(); render(); return; }
    if (t.dataset.tmode) { S.tableMode = t.dataset.tmode; persist(); render(); return; }
    if (t.dataset.view) { S.view = t.dataset.view; persist(); render(); $('main').scrollTop = 0; return; }
    if (t.id === 'prevDay') { viewGroup[S.league]--; render(); return; }
    if (t.id === 'nextDay') { viewGroup[S.league]++; render(); return; }
    var act = t.dataset.act, id = Number(t.dataset.id), m;
    if (act === 'reveal') { S.revealed[id] = true; }
    else if (act === 'hide') {
      m = findMatch(id);
      delete S.revealed[id];
      if (m && m.group <= (S.seenUpTo[S.league] || 0)) S.seenUpTo[S.league] = m.group - 1;
    }
    else if (act === 'lock') {
      m = findMatch(id);
      if (m && isLocked(m)) { delete S.locked[id]; if (isFav(m)) S.unlocked[id] = true; }
      else { S.locked[id] = true; delete S.unlocked[id]; delete S.revealed[id]; }
    }
    else if (act === 'revealAll') {
      data[S.league].matches.forEach(function (x) {
        if (x.group === viewGroup[S.league] && started(x) && !isLocked(x)) S.revealed[x.id] = true;
      });
    }
    else if (act === 'hideAll') {
      var g = viewGroup[S.league];
      data[S.league].matches.forEach(function (x) { if (x.group === g) delete S.revealed[x.id]; });
      if ((S.seenUpTo[S.league] || 0) >= g) S.seenUpTo[S.league] = g - 1;
    }
    else if (act === 'reset') {
      if (!confirm('Alle Sperren und Aufdeckungen zurücksetzen?')) return;
      S.revealed = {}; S.locked = {}; S.unlocked = {};
    }
    else if (act === 'saveApi') {
      var v = $('apiInput').value.trim();
      if (!/^https:\/\//.test(v)) { alert('Bitte eine Adresse mit https:// eingeben.'); return; }
      S.apiBase = v; persist(); refresh(true); return;
    }
    else return;
    persist(); render();
  });

  document.addEventListener('change', function (ev) {
    if (ev.target.id === 'ratingsChk') { S.ratings = ev.target.checked; persist(); render(); return; }
    if (ev.target.dataset && ev.target.dataset.fav) {
      var f = ev.target.dataset.fav;
      if (ev.target.checked) S.favs[f] = true; else delete S.favs[f];
      persist(); render(); return;
    }
    if (ev.target.id === 'namesChk') { S.showNames = ev.target.checked; persist(); render(); return; }
    if (ev.target.id === 'seenSel') { S.seenUpTo[S.league] = Number(ev.target.value); persist(); render(); }
  });

  /* ---------- Laden & Live-Aktualisierung ---------- */
  function ensureLeague() {
    var lg = S.league;
    if (!data[lg]) {
      var c = load(cacheKey(lg), null);
      if (c && c.matches) data[lg] = c;
    }
    if (data[lg] && viewGroup[lg] == null) initLeague(lg);
    if (data[lg]) loadCrests(data[lg].matches);
    if (!data[lg] || Date.now() - data[lg].fetchedAt > STALE_MS) refresh(true);
  }

  function initLeague(lg) {
    var cg = currentGroup(data[lg].matches);
    viewGroup[lg] = cg;
    if (S.seenUpTo[lg] == null) { S.seenUpTo[lg] = Math.max(0, cg - 1); persist(); }
  }

  function refresh(full) {
    var lg = S.league;
    var p;
    var d = data[lg];
    var live = d ? d.matches.filter(running) : [];
    if (full || !d) p = loadSeason(lg);
    else if (live.length) {
      var groups = {};
      live.forEach(function (m) { groups[m.group] = true; });
      p = Promise.all(Object.keys(groups).map(function (g) { return loadGroup(lg, g); }));
    } else p = Promise.resolve();
    return p.then(function () {
      if (viewGroup[lg] == null) initLeague(lg);
      render();
      if (data[lg]) loadCrests(data[lg].matches);
    }).catch(function (e) {
      lastError = e && e.message ? e.message : 'Fehler';
      render();
    });
  }

  function tick() {
    if (document.hidden) return;
    var d = data[S.league];
    if (!d) return refresh(true);
    if (Date.now() - d.fetchedAt > STALE_MS) return refresh(true);
    if (d.matches.some(running)) return refresh(false);
    render(); // Anstoßzeiten und Minuten aktualisieren
  }

  document.addEventListener('visibilitychange', function () { if (!document.hidden) tick(); });

  ensureLeague();
  render();
  pollTimer = setInterval(tick, LIVE_POLL_MS);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }

  window.__spoilerfrei = { S: S, data: data, computeTable: computeTable, computeScorers: computeScorers, rating: rating, score: score, VERSION: VERSION };
})();
