// Vol desk 2: simulation engine. Pure functions over a plain-JSON state, so the
// page can snapshot it and node can run it for balance checks.
const Engine = (() => {
  const BOOK = [
    { k: 90000, t: 'P', name: '90k put' },
    { k: 95000, t: 'P', name: '95k put' },
    { k: 100000, t: 'C', name: '100k call' },
    { k: 105000, t: 'C', name: '105k call' },
    { k: 110000, t: 'C', name: '110k call' },
  ];
  const ROUNDS = 12;
  const HOURS = 2;                 // hours per round
  const DT = HOURS / 8760;         // years per round
  const T0 = 7 / 365;              // options expire in a week
  const LIMITS = { delta: 12, vega: 2500 };
  const HEDGE_FEE = 10;            // dollars per BTC hedged
  const MAX_BREACHES = 3;
  const ARRIVALS = [1.4, 1.8, 2.5, 1.8, 1.4];
  const TOLERANCE = 2.6;           // mean vol points a customer will pay over fair
  const RELEASE_ROUND = 7;         // the 14:00-16:00 round holds the inflation print
  const CREDITS = 5;               // research runs per day
  const CROSS = 1.5;               // vol points paid to trade with another desk
  const CROSS_LOT = 5;
  const SIZES = { 1: 'Small', 2: 'Normal', 3: 'Large' };

  // ---- random numbers, seeded and stored in state ----
  function rnd(s) {
    s.seed = (s.seed + 0x6D2B79F5) | 0;
    let t = s.seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  function gauss(s) {
    const u = Math.max(rnd(s), 1e-12), v = rnd(s);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  function poisson(s, lam) {
    const L = Math.exp(-lam); let k = 0, p = 1;
    do { k++; p *= rnd(s); } while (p > L);
    return k - 1;
  }

  // ---- option maths ----
  function cdf(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989423 * Math.exp(-x * x / 2);
    const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x > 0 ? 1 - p : p;
  }
  // vol in points (55 = 55%). Returns price in dollars and greeks per contract.
  function bs(S, K, T, vol, type) {
    const v = Math.max(vol, 5) / 100, sq = v * Math.sqrt(T);
    const d1 = (Math.log(S / K) + 0.5 * v * v * T) / sq, d2 = d1 - sq;
    const pdf = 0.3989423 * Math.exp(-d1 * d1 / 2);
    const call = S * cdf(d1) - K * cdf(d2);
    return {
      price: type === 'C' ? call : call - S + K,
      delta: type === 'C' ? cdf(d1) : cdf(d1) - 1,
      gamma: pdf / (S * sq),
      vega: S * pdf * Math.sqrt(T) / 100,   // dollars per vol point
    };
  }
  // The smile. `sk` scales the tilt: above 1, downside puts get richer and upside calls cheaper.
  function skew(atm, K, S, sk) {
    const m = Math.log(K / S);
    return atm + (-0.45 * (sk === undefined ? 1 : sk) * m + 2 * m * m) * 100;
  }

  function value(s, S, atm, sk, T) {
    let v = 0;
    BOOK.forEach((o, i) => { if (s.pos[i]) v += s.pos[i] * bs(S, o.k, T, skew(atm, o.k, S, sk), o.t).price; });
    return v;
  }
  function greeks(s) {
    const g = { mtm: 0, optDelta: 0, gamma: 0, vega: 0, theta: 0 };
    BOOK.forEach((o, i) => {
      const q = s.pos[i]; if (!q) return;
      const vol = skew(s.iv, o.k, s.S, s.sk);
      const a = bs(s.S, o.k, s.T, vol, o.t);
      g.mtm += q * a.price; g.optDelta += q * a.delta;
      g.gamma += q * a.gamma; g.vega += q * a.vega;
      g.theta += q * (bs(s.S, o.k, s.T - DT, vol, o.t).price - a.price);
    });
    g.delta = g.optDelta + s.perp;
    return g;
  }
  const equity = s => s.cash + greeks(s).mtm;

  const quoteVols = s => BOOK.map(o => ({
    bid: skew(s.mark - s.width / 2, o.k, s.S, s.tilt),
    ask: skew(s.mark + s.width / 2, o.k, s.S, s.tilt),
  }));
  function quotes(s) {
    const v = quoteVols(s);
    return BOOK.map((o, i) => ({
      bid: bs(s.S, o.k, s.T, v[i].bid, o.t).price,
      ask: bs(s.S, o.k, s.T, v[i].ask, o.t).price,
    }));
  }

  const LEVELS = {
    1: { name: 'First day', rounds: 6, add: 'A calm six-round day. Set a mid vol and a spread, then hedge.' },
    2: { name: 'Event day', rounds: 12, add: 'A full twelve-round day with a scheduled inflation print. Implied vol climbs into it and collapses after.' },
    3: { name: 'Surprises', rounds: 12, add: 'One unscheduled shock: a short squeeze or a liquidation cascade. The news line hints at it.' },
    4: { name: 'Moving skew', rounds: 12, add: 'The tilt of the smile now moves. You set your own skew, and a wrong one gets your wings picked off.' },
    5: { name: 'Sizing', rounds: 12, add: 'You choose how much to trade with each customer: small, normal or large.' },
    6: { name: 'Research desk', rounds: 12, add: 'Customer flow is now lopsided, and you get five research runs a day on pricing, flow and jump models.' },
    7: { name: 'Other desks', rounds: 12, add: 'You can buy or sell options from other desks to fix your vega, paying their spread.' },
    8: { name: 'Cost of carry', rounds: 12, add: 'The hedge now costs money to hold: funding is charged every round, and big hedges move the price against you.' },
    9: { name: 'Model decay', rounds: 12, add: 'Your models go stale during the day unless you spend a run retraining them, and the futures venue goes down for one round.' },
    10: { name: 'Live desk', rounds: 12, add: 'Everything at once, with tighter limits, sharper competitors, two shocks, a noisier screen and a $12,000 stop-loss.' },
  };
  // Levels 11 to 50: three lists of ingredients, then exams and combinations.
  const REGIMES = [
    { name: 'Quiet grind', add: 'Implied vol sits in the high thirties, few customers call, and rivals quote tight. Small edges are all there is.', cfg: { ivStart: 38, ivMean: 38, arr: 0.6, tol: 1.8 } },
    { name: 'Cheap options', add: 'Spot moves more than implied vol says it should. Being short options bleeds all day; owning them pays.', cfg: { rv: 1.35 } },
    { name: 'Rich options', add: 'Spot barely moves and implied vol sinks all day. Being long options bleeds; selling them pays.', cfg: { rv: 0.55, ivMean: 46 } },
    { name: 'Rally', add: 'Spot grinds higher every round. Your strikes drift away from the money and your hedge keeps growing.', cfg: { drift: 0.006 } },
    { name: 'Selloff', add: 'Spot grinds lower every round and the skew keeps steepening as puts are bid.', cfg: { drift: -0.007, skDrift: 0.05 } },
    { name: 'Expiry day', add: 'The options expire tomorrow. Gamma and theta are several times larger and every spot move matters.', cfg: { T0days: 1.1 } },
    { name: 'Toxic tape', add: 'In many rounds a trader who knows where implied vol is going trades against you. The flow model can see them.', cfg: { toxic: 0.4 } },
    { name: 'Thin weekend', add: 'Half the usual customers, hedges that move the price a lot, and large funding swings.', cfg: { arr: 0.5, impact: 20, fundSd: 0.0012 } },
    { name: 'Two prints', add: 'Two scheduled data releases in one day, each with its own build-up and collapse in implied vol.', cfg: { prints: [4, 9] } },
  ];
  const STRESS = [
    { name: 'Jumpy tape', add: 'Spot gaps 2.5% without warning in roughly one round in six.', cfg: { jumpP: 0.18 } },
    { name: 'Three shocks', add: 'Three unscheduled squeezes or cascades in one day.', cfg: { shocks: 3 } },
    { name: 'Venue trouble', add: 'The futures venue goes down for several rounds, so delta often cannot be hedged.', cfg: { outages: 4 } },
    { name: 'Funding squeeze', add: 'Funding on the hedge is five times its usual size and can dominate the day.', cfg: { fundSd: 0.0025 } },
    { name: 'Vol of vol', add: 'Implied vol moves about three points a round instead of one.', cfg: { ivVol: 3 } },
    { name: 'Skew storm', add: 'The skew swings three times as hard as usual.', cfg: { skVol: 0.4 } },
    { name: 'Dark screen', add: 'Other desks show a range ten points wide and often wrong. You get nine research runs because you need them.', cfg: { noise: 2.5, half: 5, credits: 9 } },
    { name: 'Stale models', add: 'Your models decay two and a half times faster.', cfg: { decayMul: 2.5 } },
    { name: 'Crash day', add: 'One liquidation cascade of 8% with a fourteen-point vol spike. The news line gives one round of warning.', cfg: { shocks: 1, crash: 0.08, crashVol: 14, onlyCascade: true } },
  ];
  const RULES = [
    { name: 'Half limits', add: 'Delta and vega limits are halved.', cfg: { lim: { delta: 6, vega: 1250 } } },
    { name: 'Tight stop', add: 'A $6,000 stop-loss closes your book.', cfg: { stop: -6000 } },
    { name: 'Two runs', add: 'Only two research runs for the whole day.', cfg: { credits: 2 } },
    { name: 'Costly hedge', add: 'Hedging fees are five times higher.', cfg: { feeMul: 5 } },
    { name: 'Sharp rivals', add: 'Customers accept much less edge, and fast traders never miss a stale quote.', cfg: { tol: 1.5, fast: 1 } },
    { name: 'Wide street', add: 'Other desks charge four vol points to trade with you.', cfg: { crossPts: 4 } },
    { name: 'Whale clients', add: 'Every customer trades large size. You cannot choose smaller.', cfg: { forceSize: 3 } },
    { name: 'Long day', add: 'Eighteen rounds instead of twelve.', cfg: { rounds: 18 } },
    { name: 'One strike', add: 'A single limit breach ends the day.', cfg: { maxBreaches: 1 } },
  ];
  [REGIMES, STRESS, RULES].forEach((list, c) => list.forEach((e, i) => {
    LEVELS[11 + c * 10 + i] = { name: e.name, rounds: e.cfg.rounds || 12, add: e.add, cfg: e.cfg };
  }));
  LEVELS[20] = { name: 'Regime exam', rounds: 12, add: 'One of the nine market regimes, and nobody tells you which. Work it out from the first few rounds.', pick: true };
  LEVELS[30] = { name: 'Stress exam', rounds: 12, add: 'Random jumps, three shocks and several venue outages on the same day.', cfg: { jumpP: 0.12, shocks: 3, outages: 3 } };
  LEVELS[40] = { name: 'Rules exam', rounds: 12, add: 'Half limits, a $6,000 stop, two research runs, costly hedging and sharp rivals, all together.',
    cfg: Object.assign({}, ...RULES.slice(0, 5).map(r => r.cfg)) };
  for (let n = 41; n <= 49; n++) {
    const i = n - 41, parts = [REGIMES[(i * 2) % 9]];
    if (i < 3 || i >= 6) parts.push(RULES[(i * 4 + 1) % 9]);
    if (i >= 3) parts.push(STRESS[(i * 5 + 2) % 9]);
    const cfg = Object.assign({}, ...parts.map(x => x.cfg));
    LEVELS[n] = { name: parts.map(x => x.name).join(' + '), rounds: cfg.rounds || 12, add: 'Live desk rules, and: ' + parts.map(x => x.add).join(' '), cfg };
  }
  LEVELS[50] = { name: 'The gauntlet', rounds: 24, add: 'Two days back to back: twenty-four rounds, two prints, four shocks, random jumps, informed traders, outages, half limits and an $8,000 stop.',
    cfg: { rounds: 24, jumpP: 0.1, shocks: 4, prints: [5, 16], outages: 3, lim: { delta: 6, vega: 1250 }, stop: -8000, tol: 1.6, toxic: 0.25, ivVol: 2 } };
  const TARGETS = {11:500,12:2500,13:2750,14:2500,15:2500,16:500,17:3000,18:1000,19:3250,20:2000,21:2500,22:2000,23:2750,24:3000,25:3000,26:2750,27:500,28:1500,29:3500,30:1500,31:2500,32:2500,33:2500,34:1750,35:750,36:2500,37:5000,38:3500,39:2500,40:500,41:500,42:1500,43:1250,44:3000,45:1750,46:1250,47:500,48:500,49:500,50:500};
  function makeCfg(level) {
    const live = level === 10 || level >= 41, L = LEVELS[level];
    return Object.assign({
      rounds: L.rounds, arr: 1, tol: live ? 2.1 : TOLERANCE, fast: live ? 1 : 0.7,
      noise: level === 1 ? 0.6 : live ? 1.7 : 1.2, half: level === 1 ? 1.5 : 2,
      lim: live ? { delta: 8, vega: 1800 } : LIMITS, stop: live ? -12000 : null,
      credits: level >= 9 ? 7 : CREDITS, rv: 0.9, ivStart: 55, ivMean: 55, ivVol: level === 1 ? 0.8 : 1.2,
      skVol: 0.14, skDrift: 0, drift: 0, T0days: 7, fundSd: 0.0005, feeMul: 1, impact: 5, crossPts: CROSS,
      decayMul: 1, jumpP: 0, shocks: 1, crash: 0.035, crashVol: 6, onlyCascade: false,
      prints: level >= 2 ? [RELEASE_ROUND] : [], outages: 1, toxic: 0, forceSize: 0,
      maxBreaches: MAX_BREACHES, target: TARGETS[level] || 0,
    }, L.cfg || {});
  }
  const AT = { print: 2, surprise: 3, skew: 4, size: 5, research: 6, cross: 7, carry: 8, decay: 9, live: 10 };
  const has = (s, f) => s.level >= AT[f];
  const rel = s => { const p = s.cfg.prints.find(p => s.round >= p - 3 && s.round <= p + 1); return p === undefined ? -99 : p; };
  const evs = s => [s.surprise, s.surprise2, ...(s.more || [])].filter(e => e && e.round >= 0);
  const squeezeOn = s => evs(s).some(e => e.type === 'squeeze' && (s.round === e.round || s.round === e.round + 1));
  const cascadeNow = s => evs(s).some(e => e.type === 'cascade' && s.round === e.round);
  const squeezeEnd = s => evs(s).some(e => e.type === 'squeeze' && s.round === e.round + 1);
  const jumpRound = s => s.round === rel(s) || cascadeNow(s) || squeezeEnd(s) || !!s.jumpNow;
  const limits = s => s.cfg.lim;
  const STOP = -12000;
  const feeFor = (s, x) => (Math.abs(x) * HEDGE_FEE + (has(s, 'carry') ? s.cfg.impact * x * x : 0)) * s.cfg.feeMul;
  const jumpAccuracy = s => has(s, 'decay') ? Math.max(0.55, 0.9 - 0.06 * s.cfg.decayMul * s.modelAge) : 0.9;

  function newsFor(s) {
    const r = s.round;
    if (squeezeOn(s)) return 'Unusually heavy call buying is reported across venues.';
    if (cascadeNow(s))
      return 'Funding rates are stretched. Leverage in the system is high.';
    const RELEASE_ROUND = rel(s);
    if (r === RELEASE_ROUND) return 'The US inflation print lands at 14:30, inside this round.';
    if (r >= RELEASE_ROUND - 3 && r < RELEASE_ROUND)
      return 'Desks are paying up for options ahead of the 14:30 inflation print.';
    if (r === RELEASE_ROUND + 1) return 'The print is out. The premium people paid for it is gone.';
    return ['Quiet tape. Two-way customer flow.', 'Nothing on the calendar this round.',
      'Order books are thin but orderly.', 'Flow is balanced. Spot is drifting.'][r % 4];
  }

  // Everything that is fixed at the start of a round.
  function beginRound(s) {
    const half = s.cfg.half;
    const c = s.iv + gauss(s) * s.cfg.noise, k = s.sk + gauss(s) * 0.1;
    s.screen = {
      lo: Math.round((c - half) * 2) / 2, hi: Math.round((c + half) * 2) / 2,
      skLo: Math.round((k - 0.2) * 20) / 20, skHi: Math.round((k + 0.2) * 20) / 20,
    };
    s.flowBias = 0.5 + (rnd(s) - 0.5) * 0.4;   // share of customers who are buyers
    if (!has(s, 'skew')) s.screen.skLo = s.screen.skHi = 1;
    if (!has(s, 'research')) s.flowBias = 0.5;
    s.funding = has(s, 'carry') ? Math.round(0.6 * s.funding + s.S * gauss(s) * s.cfg.fundSd) : 0;   // dollars per BTC a long hedge pays this round
    s.outage = has(s, 'decay') && s.outageRounds.includes(s.round);
    s.modelAge++;
    s.jumpNow = rnd(s) < s.cfg.jumpP ? (rnd(s) < 0.5 ? 1 : -1) : 0;
    s.toxicNow = rnd(s) < s.cfg.toxic ? (rnd(s) < 0.5 ? 1 : -1) : 0;
    if (s.cfg.forceSize) s.size = s.cfg.forceSize;
    s.intel = {};
    s.news = (s.outage ? 'The futures venue is down for maintenance this round: no delta hedging. ' : '') + newsFor(s);
  }

  function newGame(seed, level) {
    level = LEVELS[level] ? level : 1;
    const s = {
      v: 5, level, cfg: makeCfg(level), jumpNow: 0, toxicNow: 0, modelAge: -1, funding: 0, outage: false, stopped: false, rounds: LEVELS[level].rounds, seed: seed | 0, round: 0, phase: 'quote', S: 100000, iv: 55, sk: 1, T: T0,
      pos: [0, 0, 0, 0, 0], perp: 0, cash: 0, mark: 55, width: 4, tilt: 1, size: 2,
      credits: 0, breaches: 0, fired: false, fills: [], report: null, prevFair: null,
      spotHist: [100000], pnlHist: [0],
      totals: { edge: 0, picked: 0, cross: 0, delta: 0, gamma: 0, theta: 0, vega: 0, skewp: 0, carry: 0, fees: 0, fines: 0, other: 0 },
      roundEdge: 0, roundPicked: 0, roundCross: 0, roundFees: 0, eqStart: 0, trades: 0,
    };
    const squeeze = rnd(s) < 0.5;
    const slots = squeeze ? [1, 2, 9, 10] : [2, 3, 10, 11];
    s.surprise = { type: squeeze ? 'squeeze' : 'cascade', round: slots[Math.floor(rnd(s) * 4)] };
    if (LEVELS[level].pick) Object.assign(s.cfg, REGIMES[Math.floor(rnd(s) * REGIMES.length)].cfg);
    s.rounds = s.cfg.rounds; s.T = s.cfg.T0days / 365; s.credits = s.cfg.credits;
    s.iv = s.cfg.ivStart + gauss(s) * 2;
    s.sk = 1 + gauss(s) * 0.3;
    if (!has(s, 'skew')) s.sk = 1;
    if (!has(s, 'surprise')) s.surprise.round = -99;
    if (has(s, 'live')) {
      const late = s.surprise.round < 5, sl = squeeze ? (late ? [10, 11] : [2, 3]) : (late ? [9, 10] : [1, 2]);
      s.surprise2 = { type: squeeze ? 'cascade' : 'squeeze', round: sl[Math.floor(rnd(s) * 2)] };
    }
    s.outageRounds = [];
    for (let i = 0; i < s.cfg.outages; i++) s.outageRounds.push(2 + Math.floor(rnd(s) * (s.rounds - 3)));
    if (level >= 11) {
      s.surprise.round = -99; s.surprise2 = null; s.more = [];
      for (let i = 0, tries = 0; i < s.cfg.shocks && tries < 60; tries++) {
        const r = 1 + Math.floor(rnd(s) * (s.rounds - 3));
        const type = s.cfg.onlyCascade || rnd(s) < 0.5 ? 'cascade' : 'squeeze';
        if (s.more.some(e => Math.abs(e.round - r) < 3) || s.cfg.prints.some(p => Math.abs(p - r) < 2)) continue;
        s.more.push({ type, round: r }); i++;
      }
    }
    beginRound(s);
    return s;
  }

  // Spend a research credit on one model for this round.
  function research(s, kind) {
    if (s.phase !== 'quote' || s.credits < 1 || s.intel[kind]) return s;
    const age = has(s, 'decay') ? s.modelAge * s.cfg.decayMul : 0;
    if (kind === 'retrain') { if (age > 0) { s.credits--; s.modelAge = 0; } return s; }
    s.credits--;
    if (kind === 'price') {
      const c = s.iv + gauss(s) * (0.25 + 0.2 * age), k = s.sk + gauss(s) * (0.03 + 0.03 * age);
      s.screen = {
        lo: Math.round((c - 0.5) * 2) / 2, hi: Math.round((c + 0.5) * 2) / 2,
        skLo: Math.round((k - 0.05) * 20) / 20, skHi: Math.round((k + 0.05) * 20) / 20,
      };
      s.intel.price = true;
    } else if (kind === 'flow') {
      s.intel.flow = { buyers: Math.round(Math.min(0.8, Math.max(0.2, s.flowBias + gauss(s) * 0.03 * age)) * 100), informed: squeezeOn(s) || !!s.toxicNow };
    } else if (kind === 'jump') {
      const truth = jumpRound(s), right = rnd(s) < jumpAccuracy(s);
      s.intel.jump = truth === right ? 'high' : 'low';
    }
    return s;
  }

  // Phase 1: quotes go live and customers trade against them.
  function openMarket(s) {
    if (s.phase !== 'quote') return s;
    const q = quotes(s), qv = quoteVols(s);
    s.fills = []; s.roundEdge = 0; s.roundPicked = 0; s.roundCross = 0; s.roundFees = 0;
    s.eqStart = equity(s);
    const scale = n => s.size === 1 ? Math.ceil(n / 2) : s.size === 3 ? n * 2 : n;
    const informed = squeezeOn(s), fast = s.cfg.fast, tox = s.toxicNow;
    BOOK.forEach((o, i) => {
      const fv = skew(s.iv, o.k, s.S, s.sk);
      const fair = bs(s.S, o.k, s.T, fv, o.t).price;
      const fill = (custBuys, size, kind) => {
        size = scale(size);
        const px = custBuys ? q[i].ask : q[i].bid;
        const edge = size * (custBuys ? px - fair : fair - px);
        s.pos[i] += custBuys ? -size : size;
        s.cash += custBuys ? size * px : -size * px;
        s.roundEdge += edge; if (kind !== 'customer') s.roundPicked += edge;
        s.trades++;
        s.fills.push({ i, custBuys, size, px, edge, kind, qv: custBuys ? qv[i].ask : qv[i].bid, fv });
      };
      const overAsk = qv[i].ask - fv, underBid = fv - qv[i].bid;   // vol points of edge on each side
      const n = poisson(s, ARRIVALS[i] * s.cfg.arr);
      for (let j = 0; j < n; j++) {
        const buys = rnd(s) < s.flowBias, size = 1 + Math.floor(rnd(s) * 3);
        const tol = -Math.log(Math.max(rnd(s), 1e-9)) * s.cfg.tol;
        if ((buys ? overAsk : underBid) <= tol) fill(buys, size, 'customer');
      }
      // Fast traders take any quote that is through fair value at that strike.
      if (overAsk < -0.5 && rnd(s) < fast) fill(true, Math.min(8, Math.ceil(-overAsk * 1.5) + 1), 'arb');
      if (underBid < -0.5 && rnd(s) < fast) fill(false, Math.min(8, Math.ceil(-underBid * 1.5) + 1), 'arb');
      // Someone who knows something buys calls and does not care much about price.
      if (informed && i >= 3 && overAsk <= 7 && squeezeOn(s)) fill(true, 2 + Math.floor(rnd(s) * 2), 'informed');
      if (tox && i >= 1 && i <= 3 && (tox > 0 ? overAsk : underBid) <= 6) fill(tox > 0, 2, 'informed');
    });
    s.phase = 'hedge';
    return s;
  }

  // Buy or sell the option nearest to spot from another desk, paying their spread.
  const nearest = s => BOOK.reduce((b, o, i) => Math.abs(o.k - s.S) < Math.abs(BOOK[b].k - s.S) ? i : b, 0);
  function crossQuote(s, buy) {
    const i = nearest(s), o = BOOK[i], fv = skew(s.iv, o.k, s.S, s.sk);
    const fair = bs(s.S, o.k, s.T, fv, o.t).price;
    const px = bs(s.S, o.k, s.T, fv + (buy ? s.cfg.crossPts : -s.cfg.crossPts), o.t).price;
    return { i, px, cost: Math.abs(px - fair) * CROSS_LOT };
  }
  function cross(s, buy) {
    if (s.phase !== 'hedge') return s;
    const c = crossQuote(s, buy);
    s.pos[c.i] += buy ? CROSS_LOT : -CROSS_LOT;
    s.cash += buy ? -CROSS_LOT * c.px : CROSS_LOT * c.px;
    s.roundCross -= c.cost;
    return s;
  }

  // Trade the perpetual future to remove a fraction of the net delta.
  function hedge(s, frac) {
    if (s.phase !== 'hedge' || s.outage) return s;
    const trade = -greeks(s).delta * frac;
    const fee = feeFor(s, trade);
    s.perp += trade; s.cash -= fee; s.roundFees += fee;
    return s;
  }
  const hedgeCost = (s, frac) => feeFor(s, greeks(s).delta * frac);

  // Phase 2: the clock runs, spot, vol and skew move, and the round is scored.
  function advance(s) {
    if (s.phase !== 'hedge') return s;
    const notes = []; let fines = 0;
    let g = greeks(s);
    const LIMITS = limits(s);
    if (s.outage) notes.push({ tone: 'info', text: 'The futures venue was down, so your delta rode through the round unhedged. On a day like this the only tools are smaller quotes and option trades.' });
    else if (Math.abs(g.delta) > LIMITS.delta) {
      const fee = feeFor(s, g.delta) * 5;
      s.perp -= g.delta; s.cash -= fee; fines += fee; s.breaches++;
      notes.push({ tone: 'bad', text: `Delta limit breached (${g.delta.toFixed(1)} BTC against ±${LIMITS.delta}). The risk desk flattened you at five times the usual fee.` });
      g = greeks(s);
    }
    if (Math.abs(g.vega) > LIMITS.vega) {
      fines += 750; s.cash -= 750; s.breaches++;
      notes.push({ tone: 'bad', text: `Vega limit breached ($${Math.round(Math.abs(g.vega))} per point against $${LIMITS.vega}). Fined $750. ${g.vega > 0 ? 'Sell' : 'Buy back'} options: shade your mid or trade with another desk.` });
    }

    const S0 = s.S, iv0 = s.iv, sk0 = s.sk, T0r = s.T, r = s.round, RELEASE_ROUND = rel(s);
    let ret = (iv0 * s.cfg.rv / 100) * Math.sqrt(DT) * gauss(s) + s.cfg.drift;
    let iv1 = iv0 + 0.15 * (s.cfg.ivMean - iv0) + s.cfg.ivVol * gauss(s);
    let sk1 = sk0 + 0.1 * (1 - sk0) + s.cfg.skVol * gauss(s) + s.cfg.skDrift;
    let event = null;
    if (r >= RELEASE_ROUND - 3 && r < RELEASE_ROUND) iv1 += 1.5;
    if (r === RELEASE_ROUND) {
      const up = rnd(s) < 0.5; ret += up ? 0.025 : -0.025; iv1 -= 5;
      event = `Inflation print: spot jumped ${up ? 'up' : 'down'} 2.5% and implied vol collapsed once the uncertainty was gone. Long options won on the jump and lost on the vol.`;
    }
    if (cascadeNow(s)) {
      ret -= s.cfg.crash; iv1 += s.cfg.crashVol; sk1 += 0.45;
      event = `Liquidation cascade: spot fell ${(s.cfg.crash * 100).toFixed(1)}% in minutes, implied vol spiked as everyone reached for puts. Anyone short options paid for it twice.`;
    }
    if (squeezeEnd(s)) {
      ret += 0.03; iv1 += 5; sk1 -= 0.35;
      event = 'Short squeeze: spot ripped 3%. The one-sided call buying of the last two rounds was someone who knew.';
    }
    if (s.jumpNow) { ret += s.jumpNow * 0.025; iv1 += 2; event = (event ? event + ' ' : '') + `Unscheduled jump: spot gapped ${s.jumpNow > 0 ? 'up' : 'down'} 2.5%.`; }
    if (s.toxicNow) { iv1 += s.toxicNow * 3; notes.push({ tone: 'info', text: `An informed trader was ${s.toxicNow > 0 ? 'buying' : 'selling'} options this round, ahead of a three-point ${s.toxicNow > 0 ? 'rise' : 'fall'} in implied vol.` }); }
    iv1 = Math.min(110, Math.max(25, iv1));
    sk1 = has(s, 'skew') ? Math.min(2, Math.max(0.2, sk1)) : sk0;
    const S1 = S0 * Math.exp(ret), dS = S1 - S0;

    const skewP = value(s, S0, iv0, sk1, T0r) - value(s, S0, iv0, sk0, T0r);
    s.prevFair = { iv: iv0, sk: sk0 };
    s.S = S1; s.iv = iv1; s.sk = sk1; s.T -= DT;
    const carry = -s.perp * s.funding;
    s.cash += s.perp * dS + carry;
    const eq1 = equity(s);
    const parts = {
      edge: s.roundEdge - s.roundPicked, picked: s.roundPicked, cross: s.roundCross,
      delta: g.delta * dS, gamma: 0.5 * g.gamma * dS * dS,
      theta: g.theta, vega: g.vega * (iv1 - iv0), skewp: skewP,
      carry, fees: -s.roundFees, fines: -fines,
    };
    const total = eq1 - s.eqStart;
    parts.other = total - Object.values(parts).reduce((a, b) => a + b, 0);
    for (const k in parts) s.totals[k] += parts[k];

    // What this round teaches.
    const arbs = s.fills.filter(f => f.kind === 'arb').sort((a, b) => a.edge - b.edge);
    if (arbs.length) {
      const f = arbs[0];
      notes.push({ tone: 'bad', text: `Picked off on the ${BOOK[f.i].name}. Fair vol there was ${f.fv.toFixed(1)} and you were ${f.custBuys ? 'offering at' : 'bidding'} ${f.qv.toFixed(1)}. ${arbs.every(a => a.custBuys === f.custBuys) && arbs.length >= 3 ? 'Your whole level was off.' : 'If only the wings were hit, your skew was off.'}` });
    }
    if (!s.fills.length) notes.push({ tone: 'info', text: `No trades. Fair vol was ${iv0.toFixed(1)}; your quotes were ${(s.mark - s.width / 2).toFixed(1)} at ${(s.mark + s.width / 2).toFixed(1)}. Too wide earns nothing.` });
    else if (s.fills.every(f => f.custBuys) && s.fills.length >= 3) notes.push({ tone: 'info', text: 'Every trade was a customer buying from you. One-sided flow is information: your offer may be too cheap.' });
    else if (s.fills.every(f => !f.custBuys) && s.fills.length >= 3) notes.push({ tone: 'info', text: 'Every trade was a customer selling to you. One-sided flow is information: your bid may be too high.' });
    if (Math.abs(parts.delta) > 400 && Math.abs(parts.delta) > Math.abs(parts.edge))
      notes.push({ tone: parts.delta > 0 ? 'info' : 'bad', text: `Delta ${parts.delta > 0 ? 'made' : 'lost'} more than your spread earned. That is a bet on direction, ${parts.delta > 0 ? 'and this time it paid' : 'not market making'}.` });
    if (Math.abs(parts.gamma) > 400)
      notes.push({ tone: parts.gamma > 0 ? 'good' : 'bad', text: parts.gamma > 0 ? 'Long gamma paid: you owned options and spot moved a long way.' : 'Short gamma hurt: you had sold options and spot moved a long way. Hedging delta does not protect against this.' });
    if (Math.abs(parts.vega) > 400)
      notes.push({ tone: parts.vega > 0 ? 'good' : 'bad', text: `Implied vol moved ${(iv1 - iv0) >= 0 ? 'up' : 'down'} ${Math.abs(iv1 - iv0).toFixed(1)} points and you were ${g.vega > 0 ? 'long' : 'short'} vega.` });
    if (carry < -150)
      notes.push({ tone: 'bad', text: `Funding cost you $${Math.round(-carry)} on the hedge this round. When funding runs against your hedge, a smaller option book needs a smaller hedge.` });
    if (Math.abs(parts.skewp) > 300)
      notes.push({ tone: parts.skewp > 0 ? 'good' : 'bad', text: `The skew ${sk1 > sk0 ? 'steepened' : 'flattened'} and your mix of puts and calls ${parts.skewp > 0 ? 'gained' : 'lost'} from it. Flat vega is not flat risk if you are long one wing and short the other.` });
    if (s.size === 3 && parts.picked < -300)
      notes.push({ tone: 'bad', text: 'Large size doubled what the fast traders took from you. Size up only when you trust your price.' });
    if (!notes.length && parts.edge > 0)
      notes.push({ tone: 'good', text: 'A clean round: customers paid your spread and nothing else moved much.' });

    s.report = { round: r, S0, S1, iv0, iv1, sk0, sk1, parts, total, notes, event, fills: s.fills };
    s.fills = [];
    s.spotHist.push(S1); s.pnlHist.push(eq1);
    s.round++;
    if (s.cfg.stop !== null && eq1 < s.cfg.stop) { s.fired = s.stopped = true; s.phase = 'done'; }
    else if (s.breaches >= s.cfg.maxBreaches) { s.fired = true; s.phase = 'done'; }
    else if (s.round >= s.rounds) s.phase = 'done';
    else { s.phase = 'quote'; beginRound(s); }
    return s;
  }

  function grade(raw, fired, s) {
    const pnl = raw / ((s.rounds / 12) * (s.level >= AT.size ? 1 : 0.75));
    if (s.stopped) return { title: 'Stopped out', line: 'You lost more than the desk allows in a day. The stop-loss closed your book.' };
    if (fired) return { title: 'Sent home', line: 'Three limit breaches. The risk desk closed your book.' };
    if (pnl < -4000) return { title: 'Back to the simulator', line: 'The desk lost money today. Read where it went below.' };
    if (pnl < 2500) return { title: 'Survived the day', line: 'Roughly flat. The spread you earned leaked out somewhere.' };
    if (pnl < 7000) return { title: 'Solid junior', line: 'You earned the spread and kept most of it.' };
    if (pnl < 13000) return { title: 'Desk regular', line: 'Good quoting and disciplined risk.' };
    return { title: 'Invited into the fund', line: 'An excellent session. Now do it again tomorrow.' };
  }

  return { BOOK, ROUNDS, LEVELS, has, limits, jumpAccuracy, STOP, HOURS, LIMITS, HEDGE_FEE, MAX_BREACHES, RELEASE_ROUND, CREDITS, CROSS, CROSS_LOT, SIZES,
    bs, skew, greeks, equity, quotes, quoteVols, newGame, research, openMarket, cross, crossQuote, nearest,
    hedge, hedgeCost, advance, grade };
})();
if (typeof module !== 'undefined') module.exports = Engine;
