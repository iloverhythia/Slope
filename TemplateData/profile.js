/*
 * Player profile: XP, level, gems, gem upgrades, ball skins, backgrounds,
 * Adventure progress and run stats.
 *
 * XP comes from score: every run earns score x 10 XP. Reaching level L takes
 * 50 * L * (L - 1) XP in total, so each level needs 100 XP more than the last.
 *
 * Progress is kept in this browser. Inside a Claude artifact the player can
 * also log in with Claude; the profile then lives in their own private
 * document (data/users/<id>/profile) and follows them across devices.
 * Guest progress made before logging in is added to the account once.
 *
 * Account writes are gathered up: at most one every couple of seconds, and
 * none when nothing changed (the merge game's clicks, gems and purchases come
 * in bursts). This browser also keeps its own copy of the account's progress,
 * apart from guest progress, so nothing is lost if a write can't be made and
 * nothing is ever added to the account twice.
 *
 *   SlopeProfile.get()             current profile with level info
 *   SlopeProfile.recordRun(run)    { score, gems, golds, rares, seconds } -> { xp, levelBefore, levelAfter }
 *   SlopeProfile.recordModeRun(mode, score, { dodged })   a run in a game mode (modes.js)
 *   SlopeProfile.recordPlatformer(run)   { mode, score, xpScore, gems, golds, rares, seconds, jumps } -> { xp, levelBefore, levelAfter }
 *   SlopeProfile.completePlatLevel(n, seconds)   platformer Adventure level n beaten: unlocks n + 1
 *   SlopeProfile.prestigeGain()    prestige points a Gem Prestige would give now
 *   SlopeProfile.prestige()        Gem Prestige: resets the merge game and the upgrade tree
 *                                  for prestige points; returns the points gained (0: not yet)
 *   SlopeProfile.boosts()          { gems, xp, mergeStart } from prestige points
 *   SlopeProfile.ball(id)          a ball's level: { level, xp, need, price, stage } (the equipped one without id)
 *   SlopeProfile.addBallXp(points) the equipped ball's XP from a run; returns levels gained
 *   SlopeProfile.levelUpBall(n)    spends gems on n levels (or as many as you can afford with n = Infinity); returns levels bought
 *   SlopeProfile.ballBoosts()      { gems, xp, reach } from the equipped ball's level
 *   SlopeProfile.short(n)          a gem amount for the screen: 999, 1.23K, 45.6M, 789B, 1.2T, ... (Qa, Qi, Sx, Sp, Oc, No, Dc)
 *   SlopeProfile.xpFor(score)      XP a run with that score earns
 *   SlopeProfile.addGems(n)            n can be fractional (gem multiplier): the
 *                                      fraction is kept; returns whole gems added
 *   SlopeProfile.buyUpgrade(id, price) spends gems on a gem upgrade; true if bought
 *   SlopeProfile.buyUpgrades([{ id, price }])  several at once (all or none); true if bought
 *   SlopeProfile.buySkin(id, price)   spends gems; true if bought (and equips it)
 *   SlopeProfile.equipSkin(id)
 *   SlopeProfile.buyBackground(id, price)  spends gems; true if bought (and shows it)
 *   SlopeProfile.equipBackground(id)       "none" is the game's own black
 *   SlopeProfile.buySlope(id, price) / equipSlope(id)   "track-..." and "pillar-..." styles
 *   SlopeProfile.saveMerge(state, notify)  the merge game's state (get().merge)
 *   SlopeProfile.saveClicker(state, notify)  the Core Clicker's state (get().clicker; clicker.js)
 *   SlopeProfile.savePinball(state, notify)  Neon Pinball's state (get().pinball; pinball.js)
 *   SlopeProfile.spendGems(price)          true if paid
 *   SlopeProfile.completeLevel(n)     Adventure level n beaten: unlocks n + 1
 *   SlopeProfile.onChange(fn)
 *   SlopeProfile.account           { available, signedIn, name, avatarUrl, error }
 *   SlopeProfile.signIn()          asks the viewer to allow Claude login
 */
(function () {
  "use strict";

  var LOCAL_KEY = "slope-profile";             // guest progress
  var ACCOUNT_KEY = "slope-profile-account";   // this browser's copy of the account's progress
  var FLUSH_DELAY = 2000;                      // ms: account writes at most this often
  var XP_PER_POINT = 10;
  var RECENT_RUNS = 12;

  var listeners = [];
  var data = readLocal();
  var remote = null; // { ref, id } once signed in
  var accountId = null; // the account this browser plays as (kept if writes stop working)
  var flushTimer = 0, inFlight = false, lastWritten = "", failures = 0;

  var account = {
    available: !!(window.claude && typeof window.claude.use === "function"),
    signedIn: false,
    busy: false,
    name: "",
    avatarUrl: "",
    error: "",
    details: ""      // what the last failed login saw, step by step (shown small under the error)
  };

  // Claude login only works while claude.ai shows the page (framed in its
  // viewer); opened on its own, in a separate tab of the artifact's own
  // address, every capability is missing.
  var framed = (function () { try { return window.top !== window.self; } catch (e) { return true; } })();
  var steps = [];
  function note(step) { steps.push(step); }

  // A capability, noting how it went and how long it took.
  function useCap(name) {
    var t0 = Date.now();
    return window.claude.use(name).then(function (ns) {
      note(name + (ns ? " ok" : " missing") + " " + ((Date.now() - t0) / 1000).toFixed(1) + "s");
      return ns;
    }, function (e) {
      note(name + " error " + ((e && (e.code || e.message)) || e));
      return null;
    });
  }

  function blank() {
    return { xp: 0, gems: 0, runs: 0, best: 0, total: 0, bestGems: 0, playSeconds: 0, recent: [], skins: [], skin: "classic", advUnlocked: 1, advWins: 0,
      upgrades: [], gemBank: 0, backgrounds: [], background: "none",
      slopes: [], track: "track-classic", pillar: "pillar-classic", merge: cleanMerge(null),
      gemsTotal: 0, goldTotal: 0, spent: 0, longestRun: 0, modes: cleanModes(null),
      rares: cleanRares(null), platUnlocked: 1, platWins: 0, platTimes: cleanTimes(null),
      prestige: 0, prestiges: 0, secretBest: 0, ballLevels: {}, clicker: cleanClicker(null), pinball: cleanPinball(null), fxSeen: [] };
  }

  // The Randomizer effects seen so far (fx.js ids), each once.
  function cleanSeen(list) {
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (id) {
      if (typeof id === "string" && /^[a-z0-9]{1,24}$/.test(id) && out.indexOf(id) < 0 && out.length < 500) out.push(id);
    });
    return out;
  }

  // Neon Pinball (pinball.js): tickets to spend, best score, games, all the
  // score ever made, and its upgrades. (A function, ready before the first read.)
  function cleanPinball(s) {
    function int(v, max) { v = Math.floor(+v); return isFinite(v) && v >= 0 ? Math.min(v, max) : 0; }
    s = s && typeof s === "object" ? s : {};
    var up = {};
    if (s.up && typeof s.up === "object") Object.keys(s.up).forEach(function (k) { if (/^[a-z]{1,16}$/.test(k)) { var v = int(s.up[k], 1e4); if (v) up[k] = v; } });
    // Machines: the one on the table, those bought, and the best score on each.
    var id = /^[a-z]{1,16}$/, owned = [], bests = {};
    if (Array.isArray(s.owned)) s.owned.forEach(function (k) { if (typeof k === "string" && id.test(k) && owned.indexOf(k) < 0 && owned.length < 32) owned.push(k); });
    if (s.bests && typeof s.bests === "object") Object.keys(s.bests).forEach(function (k) { if (id.test(k)) { var v = int(s.bests[k], 1e15); if (v) bests[k] = v; } });
    // stars: missions completed (each is +2% points on the table); missions: the same, all time
    return { tickets: int(s.tickets, 1e15), best: int(s.best, 1e15), games: int(s.games, 1e9), total: int(s.total, 1e18), up: up,
      stars: int(s.stars, 1e6), missions: int(s.missions, 1e9),
      table: typeof s.table === "string" && id.test(s.table) ? s.table : "classic", owned: owned, bests: bests };
  }

  // The Core Clicker (clicker.js): energy, this run's total, all-time energy,
  // taps, generators and upgrades (this run), shards (to spend), shards
  // earned (all time), shard upgrades, overclocks and when it last ran.
  // (A function, so it is ready before the profile is first read.)
  function cleanClicker(c) {
    function num(v) { v = +v; return isFinite(v) && v >= 0 ? v : 0; }
    function int(v, max) { v = Math.floor(+v); return isFinite(v) && v >= 0 ? Math.min(v, max) : 0; }
    function levels(o, max) {
      var out = {};
      o = o && typeof o === "object" ? o : {};
      Object.keys(o).forEach(function (k) { if (/^[a-z]{1,16}$/.test(k)) { var v = int(o[k], max); if (v) out[k] = v; } });
      return out;
    }
    c = c && typeof c === "object" ? c : {};
    return { energy: num(c.energy), total: num(c.total), allTime: num(c.allTime), taps: int(c.taps, 1e15),
      gens: levels(c.gens, 1e6), up: levels(c.up, 1e4), shards: int(c.shards, 1e15), earned: int(c.earned, 1e15),
      sup: levels(c.sup, 1e4), overclocks: int(c.overclocks, 1e9), last: num(c.last) };
  }

  // Ball levels: every ball (skin) has its own level, 1 to 100. The ball you
  // wear earns ball XP from runs, and gems buy levels too. While worn, each
  // level above the first is +2% gems and +1% XP, and every 10 levels +5%
  // gem pickup reach. Its look evolves at the stage levels (skins.js).
  var BALL_MAX = 100;
  var BALL_STAGES = [[1, "Rookie"], [5, "Polished"], [10, "Glowing"], [20, "Orbiting"], [30, "Sparkling"], [40, "Charged"],
    [50, "Radiant"], [75, "Mythic"], [100, "Legendary"]];
  function ballNeed(level) { return 60 + 30 * level; }                         // ball XP (score points) to the next level
  function ballPrice(level) { return Math.round(25 * Math.pow(1.3, level - 1)); }   // gems for the next level
  function ballStage(level) {
    var s = BALL_STAGES[0];
    BALL_STAGES.forEach(function (x) { if (level >= x[0]) s = x; });
    return s[1];
  }
  function cleanBalls(b) {
    var out = {}, n = 0;
    b = b && typeof b === "object" ? b : {};
    Object.keys(b).forEach(function (id) {
      var v = b[id];
      if (!/^[a-z0-9-]{1,32}$/.test(id) || !v || typeof v !== "object" || n++ > 2000) return;
      // (Runs while the profile is first read, before BALL_MAX is set: the number itself.)
      var level = Math.max(1, Math.min(100, Math.floor(+v.level) || 1)), xp = Math.max(0, Math.floor(+v.xp) || 0);
      if (level > 1 || xp > 0) out[id] = { level: level, xp: level >= 100 ? 0 : Math.min(xp, ballNeed(level) - 1) };
    });
    return out;
  }

  // Gem Prestige: each point is +25% gems and +10% XP for good, and every 3
  // points new merge balls start a level higher (up to 10).
  var PRESTIGE_GEMS = 0.25, PRESTIGE_XP = 0.1, PRESTIGE_START = 3;
  function boostsFor(points) {
    return { gems: 1 + PRESTIGE_GEMS * points, xp: 1 + PRESTIGE_XP * points, mergeStart: Math.min(10, 1 + Math.floor(points / PRESTIGE_START)) };
  }
  // A point for every 5 levels of your best merge ball, and for every 3
  // tiers of the upgrade tree you completed.
  function prestigeGain(d) {
    var centres = d.upgrades.filter(function (id) { return /C$/.test(id); }).length;
    return Math.floor(d.merge.best / 5) + Math.floor(centres / 3);
  }

  // Rare gems picked up, by rarity (gems.js).
  function rareNames() { return ["sapphire", "amethyst", "diamond", "prismatic", "cosmic"]; }
  function cleanRares(r) {
    var out = {};
    r = r && typeof r === "object" ? r : {};
    rareNames().forEach(function (k) { var v = Math.floor(+r[k]); out[k] = isFinite(v) && v > 0 ? v : 0; });
    return out;
  }

  // Best times of the platformer's Adventure levels: level -> tenths of a second.
  function cleanTimes(t) {
    var out = {}, n = 0;
    t = t && typeof t === "object" ? t : {};
    Object.keys(t).forEach(function (k) {
      var v = Math.floor(+t[k]);
      if (/^[1-9][0-9]{0,5}$/.test(k) && isFinite(v) && v > 0 && n++ < 5000) out[k] = v;
    });
    return out;
  }

  // Runs per game mode (modes.js): { runs, best, total, dodged }. Gem Rush
  // counts gems in best and total.
  // platformer: the platformer's Endless (best in metres, dodged: jumps);
  // platadv: its Adventure levels (runs: tries, best: furthest level beaten, total: levels beaten).
  function modeNames() { return ["classic", "randomizer", "advanced", "rush", "legacy", "platformer", "platadv", "sky"]; }
  function cleanModes(m) {
    function n(v) { v = Math.floor(+v); return isFinite(v) && v >= 0 ? v : 0; }
    var out = {};
    m = m && typeof m === "object" ? m : {};
    modeNames().forEach(function (k) {
      var x = m[k] && typeof m[k] === "object" ? m[k] : {};
      out[k] = { runs: n(x.runs), best: n(x.best), total: n(x.total), dodged: n(x.dodged) };
    });
    return out;
  }

  // The merge game (merge.js): best ball level, the board (a level or 0 per
  // space), clicks towards the next ball and its upgrades.
  // (A function, so it is ready before the profile is first read.)
  function mergeUpgrades() { return ["fast", "auto", "better", "lucky", "board", "charm", "double", "star", "gemball", "pay", "automerge",
    "power", "starpow", "polish", "echo", "jackpot", "multimerge", "autospecial", "background", "orderpay", "ordermore", "crate", "bomb", "combo", "autobox", "rainbow", "egg", "piggy", "boost"]; }
  function cleanMerge(m) {
    function n(v, max) { v = Math.floor(+v); return isFinite(v) && v >= 0 ? Math.min(v, max) : 0; }
    var out = { best: 0, board: [], clicks: 0, made: 0, up: {}, orders: [], delivered: 0, boxOff: false };
    m = m && typeof m === "object" ? m : {};
    out.best = n(m.best, 999999);
    out.clicks = n(m.clicks, 100);
    out.made = n(m.made, 1e12);
    // A ball's level, 0 for an empty space, or a special ball: stars are odd
    // (-1 a star, -3 a Star II... up to -19), gem balls even (-2, -4... -20),
    // a mystery crate -101, a merge bomb -102, a boost ball -103, a rainbow
    // ball -104, an egg -105, and a piggy ball -201 (empty) to -210 (full).
    out.board = Array.isArray(m.board) ? m.board.slice(0, 64).map(function (v) {
      var special = v === Math.floor(v) && ((v < 0 && v >= -20) || (v <= -101 && v >= -105) || (v <= -201 && v >= -210));
      return special ? v : n(v, 999999);
    }) : [];
    mergeUpgrades().forEach(function (k) { out.up[k] = n(m.up && m.up[k], 1000); });
    // Orders: the level each order wants (up to five), and how many were delivered.
    out.orders = Array.isArray(m.orders) ? m.orders.slice(0, 5).map(function (v) { return n(v, 999999); }) : [];
    out.delivered = n(m.delivered, 1e12);
    out.boxOff = m.boxOff === true;   // Auto open switched off
    return out;
  }

  function clean(d) {
    var b = blank();
    if (!d || typeof d !== "object") return b;
    Object.keys(b).forEach(function (k) {
      if (k === "recent") b.recent = Array.isArray(d.recent) ? d.recent.slice(-RECENT_RUNS) : [];
      else if (k === "skins") b.skins = Array.isArray(d.skins) ? d.skins.filter(isSkinId) : [];
      else if (k === "skin") b.skin = isSkinId(d.skin) ? d.skin : "classic";
      else if (k === "upgrades") b.upgrades = Array.isArray(d.upgrades) ? d.upgrades.filter(isUpgradeId) : [];
      else if (k === "backgrounds") b.backgrounds = Array.isArray(d.backgrounds) ? d.backgrounds.filter(isSkinId) : [];
      else if (k === "background") b.background = isSkinId(d.background) ? d.background : "none";
      else if (k === "merge") b.merge = cleanMerge(d.merge);
      else if (k === "clicker") b.clicker = cleanClicker(d.clicker);
      else if (k === "pinball") b.pinball = cleanPinball(d.pinball);
      else if (k === "fxSeen") b.fxSeen = cleanSeen(d.fxSeen);
      else if (k === "modes") b.modes = cleanModes(d.modes);
      else if (k === "rares") b.rares = cleanRares(d.rares);
      else if (k === "platTimes") b.platTimes = cleanTimes(d.platTimes);
      else if (k === "ballLevels") b.ballLevels = cleanBalls(d.ballLevels);
      else if (k === "slopes") b.slopes = Array.isArray(d.slopes) ? d.slopes.filter(isSlopeId) : [];
      else if (k === "track" || k === "pillar") b[k] = isSlopeId(d[k]) && d[k].indexOf(k + "-") === 0 ? d[k] : k + "-classic";
      else if (typeof d[k] === "number" && isFinite(d[k]) && d[k] >= 0) b[k] = d[k];
    });
    b.advUnlocked = Math.max(1, Math.floor(b.advUnlocked));
    b.prestige = Math.floor(b.prestige);
    b.prestiges = Math.floor(b.prestiges);
    b.secretBest = Math.max(Math.floor(b.secretBest), b.merge.best);
    b.platUnlocked = Math.max(1, Math.floor(b.platUnlocked));
    b.gems = Math.floor(b.gems);
    b.gemBank = b.gemBank < 1 ? b.gemBank : 0;
    return b;
  }

  function isSlopeId(id) {
    return typeof id === "string" && /^(track|pillar)-[a-z0-9-]{1,32}$/.test(id);
  }

  function isSkinId(id) {
    return typeof id === "string" && /^[a-z0-9-]{1,32}$/.test(id);
  }

  function isUpgradeId(id) {
    return typeof id === "string" && /^[1-9][0-9]{0,5}[LRC]$/.test(id);
  }

  function readLocal() {
    try { return clean(JSON.parse(localStorage.getItem(LOCAL_KEY) || "null")); } catch (e) { return blank(); }
  }

  function writeLocal(d) {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(d)); } catch (e) {}
  }

  function levelFor(xp) {
    var level = Math.max(1, Math.floor((1 + Math.sqrt(1 + (8 * xp) / 100)) / 2));
    var start = 50 * level * (level - 1);
    return { level: level, into: xp - start, need: 100 * level };
  }

  function snapshot() {
    var info = levelFor(data.xp);
    return Object.assign({}, data, {
      recent: data.recent.slice(),
      skins: data.skins.slice(),
      upgrades: data.upgrades.slice(),
      backgrounds: data.backgrounds.slice(),
      slopes: data.slopes.slice(),
      merge: JSON.parse(JSON.stringify(data.merge)),
      clicker: JSON.parse(JSON.stringify(data.clicker)),
      pinball: JSON.parse(JSON.stringify(data.pinball)),
      fxSeen: data.fxSeen.slice(),
      modes: JSON.parse(JSON.stringify(data.modes)),
      rares: Object.assign({}, data.rares),
      platTimes: Object.assign({}, data.platTimes),
      ballLevels: JSON.parse(JSON.stringify(data.ballLevels)),
      level: info.level,
      levelXp: info.into,
      levelNeed: info.need,
      average: data.runs ? Math.round(data.total / data.runs) : 0
    });
  }

  function changed() {
    var snap = snapshot();
    listeners.forEach(function (fn) {
      try { fn(snap, account); } catch (e) { console.error(e); }
    });
  }

  function save() {
    if (!remote) {
      // Logged in but not writing to the account just now: its copy, never guest progress.
      if (accountId) writeAccountCopy(); else writeLocal(data);
      return;
    }
    // Kept in this browser at once, written to the account a moment later.
    writeAccountCopy();
    scheduleFlush(FLUSH_DELAY);
  }

  function writeAccountCopy() {
    if (!accountId) return;
    try { localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ id: accountId, at: Date.now(), data: data })); } catch (e) {}
  }

  function readAccountCopy(id) {
    try {
      var copy = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || "null");
      return copy && copy.id === id && copy.data ? { at: +copy.at || 0, data: clean(copy.data) } : null;
    } catch (e) { return null; }
  }

  function scheduleFlush(ms) {
    if (flushTimer || !remote) return;
    flushTimer = setTimeout(flush, ms);
  }

  // One write at a time, of the whole profile, only when it changed.
  function flush() {
    flushTimer = 0;
    if (!remote) return;
    if (inFlight) { scheduleFlush(FLUSH_DELAY); return; }
    var text = JSON.stringify(data);
    if (text === lastWritten) return;
    var body = JSON.parse(text);
    body.updatedAt = Date.now();
    var forRemote = remote;
    inFlight = true;
    forRemote.ref.set(body).then(function () {
      inFlight = false;
      failures = 0;
      if (remote !== forRemote) return;
      lastWritten = text;
      if (account.error) { account.error = ""; changed(); }
    }, function (e) {
      inFlight = false;
      if (remote !== forRemote) return;
      var code = e && e.code;
      // A busy moment: try again shortly (longer when told to slow down).
      if ((code === "unavailable" || code === "resource_exhausted" || code === "quota_exceeded") && failures < 6) {
        failures++;
        scheduleFlush(code === "unavailable" ? 1000 + Math.random() * 2000 : 10000 * failures);
        return;
      }
      // The account can't take writes now: keep playing on this browser's
      // copy, which goes to the account the next time you log in.
      console.warn("Slope profile: account save failed", code);
      remote = null;
      account.signedIn = false;
      account.error = "Couldn't save to your Claude account just now. Your progress is kept on this device and goes to your account next time you log in.";
      changed();
    });
  }

  // Leaving the page: write what is waiting.
  function flushNow() {
    if (!flushTimer) return;
    clearTimeout(flushTimer);
    flush();
  }
  window.addEventListener("pagehide", flushNow);
  document.addEventListener("visibilitychange", function () { if (document.hidden) flushNow(); });

  // XP for a score; the upgrade tree can add to it (upgrades.js).
  function xpFor(score) {
    var boost = (window.SlopeUpgrades && window.SlopeUpgrades.xp ? window.SlopeUpgrades.xp() : 1) * boostsFor(data.prestige).xp * ballBoosts().xp *
      (window.SlopeClicker ? window.SlopeClicker.boosts().xp : 1) * (window.SlopePinball ? window.SlopePinball.boosts().xp : 1);
    return Math.round(Math.max(0, Math.floor(score || 0)) * XP_PER_POINT * boost);
  }

  function recordRun(run) {
    var score = Math.max(0, Math.floor(run.score || 0));
    var gems = Math.max(0, Math.floor(run.gems || 0));
    var before = levelFor(data.xp).level;
    var xp = xpFor(score);
    data.xp += xp;
    data.runs += 1;
    data.total += score;
    data.best = Math.max(data.best, score);
    data.bestGems = Math.max(data.bestGems, gems);
    data.gemsTotal += gems;
    data.goldTotal += Math.max(0, Math.floor(run.golds || 0));
    addRares(run.rares);
    data.longestRun = Math.max(data.longestRun, Math.round(run.seconds || 0));
    data.playSeconds += Math.max(0, Math.round(run.seconds || 0));
    data.recent.push({ score: score, gems: gems, at: Date.now() });
    data.recent = data.recent.slice(-RECENT_RUNS);
    save();
    changed();
    return { xp: xp, levelBefore: before, levelAfter: levelFor(data.xp).level };
  }

  function addRares(r) {
    if (!r) return;
    rareNames().forEach(function (k) { data.rares[k] += Math.max(0, Math.floor(r[k] || 0)); });
  }

  // A platformer run (platformer.js): XP from its xpScore, its gems in the
  // totals and its mode's stats; the Slope runs, best and averages stay apart.
  function recordPlatformer(run) {
    var before = levelFor(data.xp).level;
    var xp = xpFor(run.xpScore || 0);
    var seconds = Math.max(0, Math.round(run.seconds || 0));
    data.xp += xp;
    data.gemsTotal += Math.max(0, Math.floor(run.gems || 0));
    data.bestGems = Math.max(data.bestGems, Math.max(0, Math.floor(run.gems || 0)));
    data.goldTotal += Math.max(0, Math.floor(run.golds || 0));
    addRares(run.rares);
    data.playSeconds += seconds;
    data.longestRun = Math.max(data.longestRun, seconds);
    var m = data.modes[run.mode];
    if (m) {
      var score = Math.max(0, Math.floor(run.score || 0));
      m.runs += 1;
      m.best = Math.max(m.best, score);
      m.total += run.mode === "platadv" ? (run.won ? 1 : 0) : score;
      m.dodged += Math.max(0, Math.floor(run.jumps || 0));
    }
    save();
    changed();
    return { xp: xp, levelBefore: before, levelAfter: levelFor(data.xp).level };
  }

  // A platformer Adventure level beaten, in that many seconds.
  function completePlatLevel(n, seconds) {
    n = Math.floor(n);
    if (!(n >= 1)) return;
    data.platWins += 1;
    data.platUnlocked = Math.max(data.platUnlocked, n + 1);
    var tenths = Math.max(1, Math.round((seconds || 0) * 10));
    if (!data.platTimes[n] || tenths < data.platTimes[n]) data.platTimes[n] = tenths;
    save();
    changed();
  }

  // Big numbers, short: three figures and a suffix.
  var SUFFIXES = ["", "K", "M", "B", "T", "Qa", "Qi", "Sx", "Sp", "Oc", "No", "Dc"];
  function short(n) {
    n = Math.floor(+n || 0);
    var sign = n < 0 ? "-" : "";
    n = Math.abs(n);
    if (n < 1000) return sign + n;
    var i = Math.floor(Math.log10(n) / 3);
    if (i >= SUFFIXES.length) return sign + n.toExponential(2).replace("+", "").replace(/\.?0+e/, "e");
    var v = n / Math.pow(1000, i);
    // Round down so 999,999 never shows as 1000K.
    var digits = v >= 100 ? 0 : v >= 10 ? 1 : 2, f = Math.pow(10, digits);
    v = Math.floor(v * f + 1e-9) / f;
    var text = v.toFixed(digits);
    if (digits) text = text.replace(/0+$/, "").replace(/\.$/, "");   // 1.50K -> 1.5K, 2.00M -> 2M (but 100K stays 100K)
    return sign + text + SUFFIXES[i];
  }

  function addGems(n) {
    if (!(n > 0)) return 0;
    var total = data.gemBank + n;
    var whole = Math.floor(total + 1e-9);
    data.gemBank = Math.max(0, total - whole);
    data.gems += whole;
    if (accountId) writeAccountCopy(); else writeLocal(data); // the account gets them with the run
    changed();
    return whole;
  }

  function buyUpgrade(id, price) {
    price = Math.floor(price);
    if (!isUpgradeId(id) || !(price >= 0) || data.upgrades.indexOf(id) !== -1 || data.gems < price) return false;
    data.gems -= price;
    data.spent += price;
    data.upgrades.push(id);
    save();
    changed();
    return true;
  }

  // Several upgrades in one go (the tree's Buy max): one save, one change.
  function buyUpgrades(list) {
    var total = 0, seen = {};
    for (var i = 0; i < list.length; i++) {
      var id = list[i].id, price = Math.floor(list[i].price);
      if (!isUpgradeId(id) || !(price >= 0) || seen[id] || data.upgrades.indexOf(id) !== -1) return false;
      seen[id] = true;
      total += price;
    }
    if (!list.length || data.gems < total) return false;
    data.gems -= total;
    data.spent += total;
    list.forEach(function (u) { data.upgrades.push(u.id); });
    save();
    changed();
    return true;
  }

  function buySkin(id, price) {
    price = Math.floor(price);
    if (!isSkinId(id) || !(price >= 0) || data.skins.indexOf(id) !== -1 || data.gems < price) return false;
    data.gems -= price;
    data.spent += price;
    data.skins.push(id);
    data.skin = id;
    save();
    changed();
    return true;
  }

  function buyBackground(id, price) {
    price = Math.floor(price);
    if (!isSkinId(id) || !(price >= 0) || data.backgrounds.indexOf(id) !== -1 || data.gems < price) return false;
    data.gems -= price;
    data.spent += price;
    data.backgrounds.push(id);
    data.background = id;
    save();
    changed();
    return true;
  }

  function equipBackground(id) {
    if (!isSkinId(id) || (id !== "none" && data.backgrounds.indexOf(id) === -1)) return;
    data.background = id;
    save();
    changed();
  }

  // Slope styles: "track-..." for the track, "pillar-..." for the pillars.
  function buySlope(id, price) {
    price = Math.floor(price);
    if (!isSlopeId(id) || !(price >= 0) || data.slopes.indexOf(id) !== -1 || data.gems < price) return false;
    data.gems -= price;
    data.spent += price;
    data.slopes.push(id);
    data[id.split("-")[0]] = id;
    save();
    changed();
    return true;
  }

  function equipSlope(id) {
    if (!isSlopeId(id) || (!/-classic$/.test(id) && data.slopes.indexOf(id) === -1)) return;
    data[id.split("-")[0]] = id;
    save();
    changed();
  }

  // A run in a game mode ended (modes.js): its score (gems for Gem Rush);
  // extra: { dodged } for Advanced.
  function recordModeRun(mode, score, extra) {
    var m = data.modes[mode];
    if (!m) return;
    score = Math.max(0, Math.floor(score || 0));
    m.runs += 1;
    m.best = Math.max(m.best, score);
    m.total += score;
    m.dodged += Math.max(0, Math.floor((extra && extra.dodged) || 0));
    save();
    changed();
  }

  // Pinball saves after a game or a purchase; notify: tell the page (its boosts changed).
  // A Randomizer effect seen for the first time (fx.js): counted on the Career page.
  function seeEffect(id) {
    if (typeof id !== "string" || data.fxSeen.indexOf(id) >= 0) return;
    data.fxSeen = cleanSeen(data.fxSeen.concat([id]));
    save();
  }

  function savePinball(s, notify) {
    data.pinball = cleanPinball(s);
    save();
    if (notify) changed();
  }

  // The clicker saves often and quietly; notify: tell the page (its boosts changed).
  function saveClicker(c, notify) {
    data.clicker = cleanClicker(c);
    save();
    if (notify) changed();
  }

  // Merge game state. notify: tell the page (the best ball changed); plain
  // board moves and clicks are only saved.
  function saveMerge(m, notify) {
    data.merge = cleanMerge(m);
    data.secretBest = Math.max(data.secretBest, data.merge.best);
    save();
    if (notify) changed();
  }

  function spendGems(price) {
    price = Math.floor(price);
    if (!(price >= 0) || data.gems < price) return false;
    data.gems -= price;
    data.spent += price;
    save();
    changed();
    return true;
  }

  function equipSkin(id) {
    var secret = /^secret-([1-9][0-9]{0,5})$/.exec(id);
    if (secret) {
      if (+secret[1] > Math.max(data.merge.best, data.secretBest)) return;   // not reached in the merge game yet
    } else if (!isSkinId(id) || (id !== "classic" && data.skins.indexOf(id) === -1)) return;
    data.skin = id;
    save();
    changed();
  }

  // --- Ball levels ---

  function ballInfo(id) {
    id = id || data.skin;
    var b = data.ballLevels[id] || { level: 1, xp: 0 };
    return { id: id, level: b.level, xp: b.xp, need: b.level >= BALL_MAX ? 0 : ballNeed(b.level),
      price: b.level >= BALL_MAX ? 0 : ballPrice(b.level), stage: ballStage(b.level), max: BALL_MAX };
  }

  function ballBoosts() {
    var l = ballInfo().level;
    return { gems: 1 + 0.02 * (l - 1), xp: 1 + 0.01 * (l - 1), reach: 0.05 * Math.floor(l / 10) };
  }

  function setBall(id, level, xp) {
    if (level <= 1 && xp <= 0) delete data.ballLevels[id];
    else data.ballLevels[id] = { level: level, xp: xp };
  }

  // A run's score as ball XP for the ball you wear.
  function addBallXp(points) {
    points = Math.max(0, Math.floor((points || 0) * (window.SlopeClicker ? window.SlopeClicker.boosts().ballXp : 1) *   // the Core Clicker's Ball trainer
      (window.SlopePinball ? window.SlopePinball.boosts().ballXp : 1)));   // and Pinball's Golden flippers
    var b = ballInfo(), level = b.level, xp = b.xp + points, gained = 0;
    if (!points || level >= BALL_MAX) return 0;
    while (level < BALL_MAX && xp >= ballNeed(level)) { xp -= ballNeed(level); level++; gained++; }
    setBall(b.id, level, level >= BALL_MAX ? 0 : xp);
    save();
    changed();
    return gained;
  }

  // Buys up to n levels for the ball you wear with gems (n = Infinity: all you can afford).
  function levelUpBall(n) {
    var b = ballInfo(), level = b.level, cost = 0, bought = 0;
    while (bought < (n || 1) && level < BALL_MAX && data.gems - cost >= ballPrice(level)) { cost += ballPrice(level); level++; bought++; }
    if (!bought) return 0;
    data.gems -= cost;
    data.spent += cost;
    setBall(b.id, level, level >= BALL_MAX ? 0 : b.xp);
    save();
    changed();
    return bought;
  }

  // Gem Prestige: the merge game (board, balls, its upgrades) and the upgrade
  // tree start over; gems, skins (secret ones too) and everything else stay.
  function prestige() {
    var gain = prestigeGain(data);
    if (gain < 1) return 0;
    data.secretBest = Math.max(data.secretBest, data.merge.best);
    data.prestige += gain;
    data.prestiges += 1;
    data.merge = cleanMerge(null);
    data.upgrades = [];
    save();
    changed();
    return gain;
  }

  function completeLevel(n) {
    n = Math.floor(n);
    if (!(n >= 1)) return;
    data.advWins += 1;
    data.advUnlocked = Math.max(data.advUnlocked, n + 1);
    save();
    changed();
  }

  function merge(a, b) {
    return clean({
      xp: a.xp + b.xp,
      gems: a.gems + b.gems,
      runs: a.runs + b.runs,
      best: Math.max(a.best, b.best),
      total: a.total + b.total,
      bestGems: Math.max(a.bestGems, b.bestGems),
      playSeconds: a.playSeconds + b.playSeconds,
      skins: a.skins.concat(b.skins.filter(function (id) { return a.skins.indexOf(id) === -1; })),
      skin: a.skin !== "classic" ? a.skin : b.skin,
      advUnlocked: Math.max(a.advUnlocked, b.advUnlocked),
      upgrades: a.upgrades.concat(b.upgrades.filter(function (id) { return a.upgrades.indexOf(id) === -1; })),
      gemBank: (a.gemBank + b.gemBank) % 1,
      backgrounds: a.backgrounds.concat(b.backgrounds.filter(function (id) { return a.backgrounds.indexOf(id) === -1; })),
      background: a.background !== "none" ? a.background : b.background,
      slopes: a.slopes.concat(b.slopes.filter(function (id) { return a.slopes.indexOf(id) === -1; })),
      track: a.track !== "track-classic" ? a.track : b.track,
      pillar: a.pillar !== "pillar-classic" ? a.pillar : b.pillar,
      gemsTotal: a.gemsTotal + b.gemsTotal,
      goldTotal: a.goldTotal + b.goldTotal,
      rares: rareNames().reduce(function (o, k) { o[k] = a.rares[k] + b.rares[k]; return o; }, {}),
      platUnlocked: Math.max(a.platUnlocked, b.platUnlocked),
      platWins: a.platWins + b.platWins,
      prestige: a.prestige + b.prestige,
      prestiges: a.prestiges + b.prestiges,
      secretBest: Math.max(a.secretBest, b.secretBest),
      ballLevels: Object.keys(a.ballLevels).concat(Object.keys(b.ballLevels)).reduce(function (o, id) {
        var x = a.ballLevels[id] || { level: 1, xp: 0 }, y = b.ballLevels[id] || { level: 1, xp: 0 };
        o[id] = x.level !== y.level ? (x.level > y.level ? x : y) : { level: x.level, xp: Math.max(x.xp, y.xp) };
        return o;
      }, {}),
      platTimes: Object.keys(a.platTimes).concat(Object.keys(b.platTimes)).reduce(function (o, k) {
        var x = a.platTimes[k], y = b.platTimes[k];
        o[k] = x && y ? Math.min(x, y) : x || y;
        return o;
      }, {}),
      spent: a.spent + b.spent,
      longestRun: Math.max(a.longestRun, b.longestRun),
      modes: modeNames().reduce(function (o, k) {
        var x = a.modes[k], y = b.modes[k];
        o[k] = { runs: x.runs + y.runs, best: Math.max(x.best, y.best), total: x.total + y.total, dodged: x.dodged + y.dodged };
        return o;
      }, {}),
      // The clicker that has made more energy over all time wins.
      clicker: a.clicker.allTime >= b.clicker.allTime ? a.clicker : b.clicker,
      pinball: a.pinball.total >= b.pinball.total ? a.pinball : b.pinball,
      fxSeen: cleanSeen(a.fxSeen.concat(b.fxSeen)),
      merge: {
        best: Math.max(a.merge.best, b.merge.best),
        board: a.merge.board.some(Boolean) ? a.merge.board : b.merge.board,
        clicks: a.merge.clicks,
        made: a.merge.made + b.merge.made,
        up: mergeUpgrades().reduce(function (o, k) { o[k] = Math.max(a.merge.up[k], b.merge.up[k]); return o; }, {}),
        orders: a.merge.orders.length ? a.merge.orders : b.merge.orders,
        delivered: a.merge.delivered + b.merge.delivered,
        boxOff: a.merge.boxOff
      },
      advWins: a.advWins + b.advWins,
      recent: a.recent.concat(b.recent).sort(function (x, y) { return (x.at || 0) - (y.at || 0); })
    });
  }

  // A store call, tried once more after a moment if the store was briefly unavailable.
  function retry(call) {
    return call().catch(function (e) {
      if (!e || e.code !== "unavailable") throw e;
      return new Promise(function (r) { setTimeout(r, 800 + Math.random() * 1200); }).then(call);
    });
  }

  function fail(code) { var e = new Error(code); e.code = code; return e; }

  function connect() {
    return Promise.all([useCap("user"), useCap("db")]).then(function (caps) {
      var user = caps[0], db = caps[1];
      if (!user || !db) throw fail("unavailable");
      return Promise.all([user.id(), user.me()]).then(function (who) {
        var id = who[0], me = who[1];
        if (!id) throw fail("no-identity");
        var ref = db.doc("data/users/" + id + "/profile");
        return retry(function () { return ref.get(); }).then(function (snap) {
          var body = snap.exists ? snap.data() : null;
          var saved = body ? clean(body) : blank();
          // Progress this browser kept for the account and never got to write.
          var copy = readAccountCopy(id);
          var newer = !!copy && copy.at > ((body && +body.updatedAt) || 0);
          if (newer) saved = copy.data;
          var guest = readLocal();
          var hasGuest = guest.runs > 0 || guest.gems > 0 || guest.skins.length > 0 || guest.advUnlocked > 1 || guest.upgrades.length > 0 ||
            guest.backgrounds.length > 0 || guest.slopes.length > 0 || guest.merge.best > 0;
          data = hasGuest ? merge(saved, guest) : saved;
          remote = { ref: ref, id: id };
          accountId = id;
          failures = 0;
          lastWritten = body && !newer ? JSON.stringify(clean(body)) : "";
          account.signedIn = true;
          account.name = me.name || "";
          account.avatarUrl = me.avatarUrl || "";
          account.error = "";
          if (hasGuest) writeLocal(blank()); // guest progress now belongs to the account
          writeAccountCopy();
          if (hasGuest || newer || !body) scheduleFlush(0);
          changed();
        });
      });
    });
  }

  var connecting = null;   // one login at a time

  function signIn() {
    if (!account.available || account.signedIn || account.busy) return Promise.resolve();
    account.busy = true;
    account.error = "";
    account.details = "";
    steps = [framed ? "framed" : "own page"];
    changed();
    return useCap("permissions").then(function (perms) {
      return perms ? perms.request(["user", "db"]) : null;
    }).then(function (states) {
      if (states) note("allowed: user " + states.user + ", db " + states.db);
      if (states && (states.user === "denied" || states.db === "denied")) throw fail("denied");
      // Anything else: just try (what the store answers is what counts).
      return connecting || connect();
    }).catch(function (e) {
      var code = (e && e.code) || "error";
      if (code !== "denied" && code !== "unavailable") note("failed: " + code);
      account.error = code === "denied"
        ? "Login was not allowed. You can turn it on in the artifact's Permissions menu."
        : code === "unavailable" && !framed
          ? "Claude login only works on the game's claude.ai page, not when the game is open in a tab of its own. Your progress is saved on this device."
          : code === "unavailable" || code === "not_granted" || code === "capability_disabled"
            ? "Claude didn't let the game use your account this time. Reload the page and try again; until then your progress is saved on this device."
            : "Couldn't log in with Claude just now. Your progress is saved on this device; try again in a moment.";
      account.details = steps.join(" \u00b7 ");
      console.warn("Slope profile: login failed", code, account.details);
    }).then(function () {
      account.busy = false;
      changed();
    });
  }

  // Log back in without asking when the viewer already allowed it: once the
  // game has loaded (its first menu), so the page isn't busy starting the
  // game while Claude answers.
  function autoLogin() {
    if (!account.available || account.signedIn || account.busy) return;
    steps = [framed ? "framed" : "own page", "auto"];
    useCap("permissions").then(function (perms) {
      return perms ? perms.state() : null;
    }).then(function (states) {
      if (states) note("allowed: user " + states.user + ", db " + states.db);
      if (states && states.user === "granted" && states.db === "granted" && !account.signedIn && !account.busy) {
        connecting = connect();
        return connecting;
      }
      return null;
    }).catch(function (e) {
      note("auto failed: " + ((e && e.code) || e));
    }).then(function () { connecting = null; });
  }

  if (account.available && framed) {
    var autoDone = false;
    var autoGo = function () { if (autoDone) return; autoDone = true; setTimeout(autoLogin, 300); };
    if (window.SlopeGame) window.SlopeGame.on("menu", autoGo);
    setTimeout(autoGo, 30000);   // if the menu signal never comes
  }

  window.SlopeProfile = {
    get: snapshot,
    levelFor: levelFor,
    xpPerPoint: XP_PER_POINT,
    xpFor: xpFor,
    recordRun: recordRun,
    addGems: addGems,
    buySkin: buySkin,
    buyUpgrade: buyUpgrade,
    buyUpgrades: buyUpgrades,
    buyBackground: buyBackground,
    buySlope: buySlope,
    saveMerge: saveMerge,
    saveClicker: saveClicker,
    savePinball: savePinball,
    seeEffect: seeEffect,
    recordModeRun: recordModeRun,
    recordPlatformer: recordPlatformer,
    prestigeGain: function () { return prestigeGain(data); },
    prestige: prestige,
    boosts: function () { return boostsFor(data.prestige); },
    boostsFor: boostsFor,
    short: short,
    ball: ballInfo,
    addBallXp: addBallXp,
    levelUpBall: levelUpBall,
    ballBoosts: ballBoosts,
    ballStages: BALL_STAGES,
    completePlatLevel: completePlatLevel,
    spendGems: spendGems,
    equipSlope: equipSlope,
    equipBackground: equipBackground,
    equipSkin: equipSkin,
    completeLevel: completeLevel,
    signIn: signIn,
    account: account,
    onChange: function (fn) { listeners.push(fn); fn(snapshot(), account); }
  };
})();
