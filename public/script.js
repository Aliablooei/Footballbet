(() => {
  "use strict";
  const API = String(window.EPICORE_API || "").replace(/\/+$/, "");
  const DICT = window.EPICORE_I18N;
  const S = { lang: "fa", theme: "green", view: "dashboard", token: "", comps: null, meta: null, filters: { market: "", level: "", competition: "", country: "", q: "", sort: "score", range: "upcoming", status: "" } };

  // ------------------------------------------------------------------ tiny helpers (no innerHTML anywhere: all text goes through textContent)
  const $ = (id) => document.getElementById(id);
  const t = (k) => DICT[S.lang][k] ?? k;
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
      else if (k === "dataset") Object.assign(el.dataset, v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    const add = (c) => { if (c == null || c === false) return; if (Array.isArray(c)) c.forEach(add); else el.append(c instanceof Node ? c : document.createTextNode(String(c))); };
    kids.forEach(add);
    return el;
  }
  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const loc = () => (S.lang === "fa" ? "fa-IR" : "en-GB");
  const num = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? t("none") : Number(v).toLocaleString(loc(), { minimumFractionDigits: d, maximumFractionDigits: d }));
  const ps = () => (S.lang === "fa" ? "٪" : "%");
  const pct = (p) => (p == null ? t("none") : `${num(p * 100, 1)}${ps()}`);
  const odds = (o) => (o == null ? t("none") : num(o, 2));
  const dt = (iso) => { if (!iso) return t("none"); const d = new Date(iso); return Number.isNaN(d.getTime()) ? t("none") : new Intl.DateTimeFormat(loc(), { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Tehran" }).format(d); };
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u) ? u : null);
  const parseJson = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

  function marketName(m) { return t("market_" + m); }
  function selectionLabel(market, selection) {
    if (!selection) return "";
    if (market === "BTTS") return selection === "YES" ? t("btts_yes") : t("btts_no");
    const m = /^(OVER|UNDER)_(\d+(?:\.\d+)?)$/.exec(selection);
    if (m) return `${t("sel_" + m[1])} ${num(Number(m[2]), 1)} ${market === "TOTAL_CORNERS" ? t("corners_word") : t("goals_word")}`;
    return t("sel_" + selection);
  }
  const statusLabel = (s) => t("st_" + s) === "st_" + s ? s : t("st_" + s);

  // ------------------------------------------------------------------ API client
  async function api(path, { method = "GET", body, admin = false } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25000);
    try {
      const headers = { Accept: "application/json" };
      if (body) headers["Content-Type"] = "application/json";
      if (admin) headers.Authorization = `Bearer ${S.token}`;
      const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { const e = new Error(data.message || data.error || `HTTP ${res.status}`); e.status = res.status; e.code = data.error; throw e; }
      setConn(true);
      return data;
    } catch (e) {
      if (!e.status) setConn(false);
      throw e;
    } finally { clearTimeout(timer); }
  }
  function setConn(ok) {
    const c = $("connection");
    c.classList.toggle("online", !!ok);
    $("connText").textContent = ok ? t("online") : t("offline");
  }
  const qs = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== "" && v != null) p.set(k, v); const s = p.toString(); return s ? "?" + s : ""; };

  // ------------------------------------------------------------------ shared components
  function chip(text, cls = "") { return h("span", { class: "chip " + cls, text }); }
  function levelBadge(level) { return level ? h("span", { class: "badge lvl-" + level, text: t("level_" + level) }) : h("span", { class: "badge lvl-none", text: t("no_signal") }); }
  function evalChip(status) { const s = status || "pending"; return chip(t("ev_" + s), "ev-" + s); }
  function logo(url, name) {
    const u = safeUrl(url);
    const fallback = h("span", { class: "logo ph", text: (name || "?").trim().charAt(0).toUpperCase() });
    if (!u) return fallback;
    const img = h("img", { class: "logo", src: u, alt: "", loading: "lazy", referrerpolicy: "no-referrer", width: "28", height: "28" });
    img.addEventListener("error", () => img.replaceWith(fallback));
    return img;
  }
  const empty = (key) => h("div", { class: "empty-state", text: t(key) });
  const spinner = () => h("div", { class: "empty-state", text: t("loading") });
  const errorBox = (e) => h("div", { class: "notice err", role: "alert" }, e && e.status ? `${t("err_generic")}: ${e.message}` : t("err_api"));
  function sectionHead(eyebrow, title, extra) { return h("section", { class: "section-head" }, h("div", {}, h("span", { class: "eyebrow", text: eyebrow }), h("h2", { text: title })), extra || null); }
  function bar(value, max = 1, cls = "") { const w = Math.max(0, Math.min(100, (value / max) * 100)); return h("div", { class: "bar " + cls }, h("i", { style: `width:${w}%` })); }
  function kv(label, value) { return h("div", { class: "kv" }, h("span", { text: label }), h("b", {}, value)); }

  async function competitions() {
    if (!S.comps) { try { S.comps = (await api("/api/competitions")).competitions || []; } catch { S.comps = []; } }
    return S.comps;
  }
  async function filterBar(opts) {
    const comps = await competitions();
    const countries = [...new Set(comps.map((c) => c.country).filter(Boolean))].sort();
    const F = S.filters;
    const sel = (key, label, options) => h("label", { class: "field" }, h("span", { text: label }),
      h("select", { onchange: (e) => { F[key] = e.target.value; opts.onchange(); } }, [h("option", { value: "", text: t("all") }), ...options.map(([v, l]) => h("option", { value: v, text: l, selected: String(F[key]) === String(v) }))]));
    const row = [];
    if (opts.search !== false) row.push(h("label", { class: "field grow" }, h("span", { text: t("search_ph") }), h("input", { type: "search", value: F.q, placeholder: t("search_ph"), maxlength: "60", oninput: (e) => { clearTimeout(filterBar.timer); filterBar.timer = setTimeout(() => { F.q = e.target.value.trim(); opts.onchange(); }, 350); } })));
    if (opts.market) row.push(sel("market", t("f_market"), ["1X2", "TOTAL_GOALS", "BTTS", "TOTAL_CORNERS"].map((m) => [m, marketName(m)])));
    if (opts.level) row.push(sel("level", t("f_level"), [["A", t("level_A")], ["B", t("level_B")]]));
    if (opts.country) row.push(sel("country", t("f_country"), countries.map((c) => [c, c])));
    if (opts.league) row.push(sel("competition", t("f_league"), comps.map((c) => [c.id, `${c.name}${c.country ? " · " + c.country : ""}`])));
    if (opts.range) row.push(h("label", { class: "field" }, h("span", { text: t("f_range") }), h("select", { onchange: (e) => { F.range = e.target.value; opts.onchange(); } }, ["today", "upcoming", "all"].map((v) => h("option", { value: v, text: t("range_" + v), selected: F.range === v })))));
    if (opts.sort) row.push(h("label", { class: "field" }, h("span", { text: t("f_sort") }), h("select", { onchange: (e) => { F.sort = e.target.value; opts.onchange(); } }, ["score", "time"].map((v) => h("option", { value: v, text: t("sort_" + v), selected: F.sort === v })))));
    return h("div", { class: "filters" }, row);
  }
  function rangeParams() {
    const r = S.filters.range, now = new Date();
    if (r === "today") { const a = new Date(now); a.setHours(0, 0, 0, 0); const b = new Date(a.getTime() + 864e5); return { from: a.toISOString(), to: b.toISOString() }; }
    if (r === "upcoming") return { from: new Date(now.getTime() - 2 * 3600e3).toISOString() };
    return { from: "2000-01-01T00:00:00.000Z" };
  }

  /** Value Bet (EV against REAL market odds) is shown separately from the Signal (statistical quality). */
  function valueChip(vb) {
    if (!vb) return h("small", { class: "muted", text: t("vb_none") });
    if (vb.isValue) return chip(`${t("value_bet")} · ${t("ev")} ${vb.ev >= 0 ? "+" : ""}${pct(vb.ev)}`, "ok");
    const why = (vb.blockedBy || [])[0];
    return h("small", { class: "muted", text: `${t("vb_not")}${why ? " — " + (t("vb_" + why) === "vb_" + why ? why : t("vb_" + why)) : ""}` });
  }
  function signalCard(s) {
    const probability = s.probability, flags = parseJson(s.flags_json);
    const line = h("article", { class: "signal-card", tabindex: "0", role: "button", onclick: () => openMatch(s.match_id), onkeydown: (e) => { if (e.key === "Enter") openMatch(s.match_id); } },
      h("div", { class: "sc-top" },
        h("div", { class: "teams-row" }, logo(s.home_logo, s.home_name), h("b", { text: s.home_name || "—" }), h("span", { class: "vs", text: "VS" }), h("b", { text: s.away_name || "—" }), logo(s.away_logo, s.away_name)),
        h("div", { class: "sc-score" }, h("strong", { text: num(s.score, 0) }), levelBadge(s.signal_level))),
      h("div", { class: "match-meta", text: `${s.competition_name || ""}${s.country ? " · " + s.country : ""} · ${dt(s.kickoff_at)}` }),
      h("div", { class: "sc-pick" }, h("span", { class: "eyebrow", text: marketName(s.market) }), h("b", { text: selectionLabel(s.market, s.selection) })),
      h("div", { class: "sc-grid" },
        kv(t("probability"), pct(probability)), kv(t("fair_odds"), odds(s.fair_odds)),
        kv(t("market_odds"), s.market_odds != null ? odds(s.market_odds) : h("small", { text: t("no_odds") })),
        kv(t("value_bet"), valueChip(s.value_bet)), kv(t("confidence"), pct(s.confidence)), kv(t("lineup"), chip(s.lineups_confirmed ? t("lineup_ok") : t("lineup_wait"), s.lineups_confirmed ? "ok" : "wait")),
        kv(t("updated"), h("small", { text: dt(s.issued_at) }))),
      h("div", { class: "sc-foot" }, evalChip(s.eval_status), s.eval_status && s.actual_outcome ? h("small", { text: s.actual_outcome }) : null, s.model_version_id ? h("small", { class: "muted", text: `${t("model")}: ${s.model_version_id}` }) : null, flags && flags.line ? h("small", { class: "muted", text: `· ${flags.line}` }) : null));
    return line;
  }
  function matchCard(m) {
    return h("article", { class: "match-card", tabindex: "0", role: "button", onclick: () => openMatch(m.id), onkeydown: (e) => { if (e.key === "Enter") openMatch(m.id); } },
      h("div", {},
        h("div", { class: "league-name", text: `${m.competition_name || ""}${m.country ? " · " + m.country : ""}` }),
        h("div", { class: "teams-row" }, logo(m.home_logo, m.home_name), h("b", { text: m.home_name || "—" }), h("span", { class: "vs", text: m.home_score != null ? `${num(m.home_score)}–${num(m.away_score)}` : "VS" }), h("b", { text: m.away_name || "—" }), logo(m.away_logo, m.away_name)),
        h("div", { class: "match-meta" }, dt(m.kickoff_at), " · ", chip(statusLabel(m.analysis_status), "st-" + m.analysis_status), " ", chip(m.lineups_confirmed ? t("lineup_ok") : t("lineup_wait"), m.lineups_confirmed ? "ok" : "wait"))),
      h("div", { class: "signal-pill" }, h("b", { text: m.signal_score != null ? num(m.signal_score, 0) : "—" }), h("small", { text: m.signal_count ? `${num(m.signal_count)} ${t("m_signals")}` : t("no_signal") })));
  }

  // ------------------------------------------------------------------ match detail dialog
  async function openMatch(id) {
    const dlg = $("dialog"), box = clear($("dialogContent"));
    box.append(spinner());
    if (!dlg.open) dlg.showModal();
    try {
      const d = await api(`/api/matches/${encodeURIComponent(id)}`);
      clear(box);
      const m = d.match;
      box.append(h("span", { class: "eyebrow", text: t("d_title") }), h("h2", { text: `${m.home} — ${m.away}` }),
        h("p", { class: "detail-muted", text: `${m.competition || ""} · ${dt(m.kickoff_at)}` }),
        h("div", { class: "chips" }, chip(statusLabel(m.analysis_status), "st-" + m.analysis_status), chip(m.lineups_confirmed ? t("lineup_ok") : t("lineup_wait"), m.lineups_confirmed ? "ok" : "wait"), d.result ? chip(`${t("d_result")}: ${num(d.result.home_score)}–${num(d.result.away_score)}`, "ok") : null));
      if (d.lineups) box.append(h("h3", { text: t("d_lineups") }), h("div", { class: "lineups" }, d.lineups.teams.map((x) => h("div", { class: "lineup" }, h("b", { text: `${t("d_formation")}: ${x.formation || "—"}` }), h("small", { text: `${num(x.startXI.length)} + ${num(x.substitutes)}` })))));
      if (!d.analysis) { box.append(h("div", { class: "notice", text: t("d_not_analyzed") })); return; }
      const a = d.analysis;
      box.append(h("h3", { text: t("d_analysis") }), h("div", { class: "kv-grid" }, kv(t("d_xg"), `${num(a.xg?.home, 2)} – ${num(a.xg?.away, 2)}`), kv(t("d_sample"), `${num(a.sample?.nHome)} / ${num(a.sample?.nAway)}`), kv(t("model"), a.model_version), kv(t("updated"), dt(a.completed_at)), kv(t("market_odds"), d.odds_captured_at ? dt(d.odds_captured_at) : t("no_odds"))));
      if (a.flags && a.flags.length) box.append(h("h3", { text: t("d_flags") }), h("ul", { class: "flags" }, a.flags.map((f) => h("li", { text: f }))));
      const byMarket = {};
      for (const p of d.predictions) (byMarket[p.market] ||= []).push(p);
      box.append(h("h3", { text: t("d_predictions") }));
      for (const [market, rows] of Object.entries(byMarket)) {
        box.append(h("div", { class: "pred-block" }, h("b", { class: "eyebrow", text: marketName(market) }), rows.map((p) => {
          const comps = p.score_components;
          return h("div", { class: "pred-row" + (p.signal_level ? " has-signal" : "") },
            h("div", { class: "pred-main" }, h("span", { text: selectionLabel(p.market, p.selection) }), h("b", { text: pct(p.probability) })),
            bar(p.probability),
            h("div", { class: "pred-sub" }, h("small", { text: `${t("fair_odds")}: ${odds(p.fair_odds)}` }), p.value_bet?.marketOdds != null ? h("small", { text: `${t("market_odds")}: ${odds(p.value_bet.marketOdds)}` }) : null, valueChip(p.value_bet), p.signal_level ? [levelBadge(p.signal_level), h("small", { text: `${t("score")}: ${num(p.score, 1)}` })] : null),
            comps ? h("details", {}, h("summary", { text: t("d_components") }), Object.entries(comps).map(([k, v]) => h("div", { class: "comp" }, h("span", { text: t("c_" + k) }), bar(v), h("small", { text: num(v, 2) })))) : null);
        })));
      }
    } catch (e) { clear(box).append(errorBox(e)); }
  }

  // ------------------------------------------------------------------ views
  async function viewDashboard(root) {
    const now = new Date(), in24 = new Date(now.getTime() + 864e5);
    root.append(h("section", { class: "hero" }, h("div", {}, h("span", { class: "eyebrow", text: "MATCH INTELLIGENCE SYSTEM" }), h("h1", {}, t("hero_title_a"), h("br"), h("em", { text: t("hero_title_b") })), h("p", { text: t("hero_sub") })), h("div", { class: "hero-orb" }, h("span", { text: "EP" }), h("b", { text: "CORE" }))));
    const metrics = h("section", { class: "metric-grid" });
    root.append(metrics);
    const top = h("div", { class: "card-list" }, spinner()), next = h("div", { class: "match-list" }, spinner());
    root.append(sectionHead("OPPORTUNITIES", t("sec_top"), h("a", { class: "outline-btn", href: "#/ranking", text: t("more_ranking") })), top, sectionHead("PRE-MATCH CENTER", t("sec_next"), h("a", { class: "outline-btn", href: "#/matches", text: t("nav_matches") })), next, h("p", { class: "disclaimer", text: t("disclaimer") }));
    try {
      const [rank, ms] = await Promise.all([api("/api/ranking"), api("/api/matches" + qs({ from: new Date(now.getTime() - 2 * 3600e3).toISOString(), limit: 200 }))]);
      const matches = ms.matches || [];
      const in24h = matches.filter((m) => new Date(m.kickoff_at) <= in24);
      const metric = (label, value, sub) => h("article", { class: "metric" }, h("span", { text: label }), h("strong", { text: num(value) }), h("small", { text: sub }));
      clear(metrics).append(metric(t("m_upcoming"), in24h.length, ""), metric(t("m_signals"), (rank.signals || []).length, `≥ ${num(70)}`), metric(t("m_waiting"), matches.filter((m) => ["received", "waiting_lineups"].includes(m.analysis_status)).length, ""), metric(t("m_analyzed"), matches.filter((m) => ["analysis_succeeded", "finished", "result_recorded", "evaluated"].includes(m.analysis_status)).length, ""));
      clear(top).append(...((rank.signals || []).slice(0, 5).map(signalCard)));
      if (!top.children.length) top.append(empty("empty_signals"));
      clear(next).append(...matches.filter((m) => new Date(m.kickoff_at) >= now).slice(0, 6).map(matchCard));
      if (!next.children.length) next.append(empty("empty_matches"));
    } catch (e) { clear(top).append(errorBox(e)); clear(next); clear(metrics); }
  }

  async function listView(root, { titleKey, eyebrow, endpoint, params, render, filters, emptyKey, extra }) {
    const list = h("div", { class: "card-list" });
    const load = async () => {
      clear(list).append(spinner());
      try {
        const data = await api(endpoint + qs(params()));
        const rows = data.signals || data.matches || data.value_bets || [];
        clear(list);
        if (extra) list.append(...[].concat(extra(rows) || []));
        if (!rows.length) list.append(empty(emptyKey)); else list.append(...rows.map(render));
      } catch (e) { clear(list).append(errorBox(e)); }
    };
    root.append(sectionHead(eyebrow, t(titleKey), h("button", { class: "outline-btn", type: "button", onclick: load, text: t("refresh") })), await filterBar({ ...filters, onchange: load }), list);
    await load();
  }
  const viewSignals = (root) => listView(root, { titleKey: "sec_signals_today", eyebrow: "SIGNALS", endpoint: "/api/signals", emptyKey: "empty_signals", render: signalCard,
    filters: { market: true, level: true, country: true, league: true, range: true, sort: true },
    params: () => ({ ...rangeParams(), market: S.filters.market, level: S.filters.level, competition: S.filters.competition, country: S.filters.country, q: S.filters.q, sort: S.filters.sort === "time" ? "time" : "score", limit: 200 }) });
  const viewMatches = (root) => listView(root, { titleKey: "sec_matches", eyebrow: "MATCHES", endpoint: "/api/matches", emptyKey: "empty_matches", render: matchCard,
    filters: { country: true, league: true, range: true },
    params: () => ({ ...rangeParams(), competition: S.filters.competition, country: S.filters.country, q: S.filters.q, limit: 200 }) });
  const viewRanking = (root) => listView(root, { titleKey: "sec_ranking", eyebrow: "RANKING", endpoint: "/api/ranking", emptyKey: "empty_signals", render: (s, i) => h("div", { class: "rank-row" }, h("span", { class: "rank-n", text: num(i + 1) }), signalCard(s)), filters: { search: false }, params: () => ({}) });
  const valueBetCard = (v) => h("article", { class: "signal-card", tabindex: "0", role: "button", onclick: () => openMatch(v.match_id), onkeydown: (e) => { if (e.key === "Enter") openMatch(v.match_id); } },
    h("div", { class: "sc-top" }, h("div", { class: "teams-row" }, h("b", { text: v.home_name || "—" }), h("span", { class: "vs", text: "VS" }), h("b", { text: v.away_name || "—" })), h("div", { class: "sc-score" }, valueChip(v.value_bet), v.signal ? levelBadge(v.signal_level) : h("small", { class: "muted", text: t("vb_no_signal") }))),
    h("div", { class: "match-meta", text: `${v.competition_name || ""} · ${dt(v.kickoff_at)}` }),
    h("div", { class: "sc-pick" }, h("span", { class: "eyebrow", text: marketName(v.market) }), h("b", { text: selectionLabel(v.market, v.selection) })),
    h("div", { class: "sc-grid" }, kv(t("probability"), pct(v.probability)), kv(t("fair_odds"), odds(v.fair_odds)), kv(t("market_odds"), odds(v.value_bet.marketOdds)), kv(t("ev"), pct(v.value_bet.ev)), kv(t("vb_overround"), num(v.value_bet.overround, 3)), kv(t("vb_books"), num(v.value_bet.bookmakers))));
  const viewValueBets = (root) => listView(root, { titleKey: "sec_valuebets", eyebrow: "VALUE BETS", endpoint: "/api/value-bets", emptyKey: "empty_vb", render: valueBetCard, filters: { search: false }, params: () => ({}) });
  const viewHistory = (root) => listView(root, { titleKey: "sec_history", eyebrow: "HISTORY", endpoint: "/api/signals/history", emptyKey: "empty_signals", render: signalCard,
    filters: { market: true, level: true, league: true, search: false },
    params: () => ({ market: S.filters.market, level: S.filters.level, competition: S.filters.competition, limit: 200 }),
    extra: (rows) => { const done = rows.filter((r) => ["won", "lost"].includes(r.eval_status)); if (!done.length) return null; const won = done.filter((r) => r.eval_status === "won").length; return h("div", { class: "notice", text: `${t("p_hit")}: ${num(won)} / ${num(done.length)} (${pct(won / done.length)})${done.length < 100 ? " — " + t("p_unreliable") : ""}` }); } });

  async function viewLeagues(root) {
    const comps = await competitions();
    const countries = [...new Set(comps.map((c) => c.country).filter(Boolean))].sort();
    root.append(sectionHead("LEAGUES", t("sec_leagues")));
    if (!comps.length) { root.append(empty("empty_generic")); return; }
    for (const country of countries) {
      root.append(h("h3", { class: "country-h", text: country }), h("div", { class: "league-grid" }, comps.filter((c) => c.country === country).map((c) => h("article", { class: "league-card" }, h("b", { text: c.name }), h("small", { text: `${t("tier")} ${num(c.tier)} · ${num(c.match_count)} ${t("leagues_matches")}` }), h("button", { class: "outline-btn", type: "button", text: t("leagues_open"), onclick: () => { S.filters.competition = c.id; S.filters.country = ""; location.hash = "#/matches"; } })))));
    }
  }

  function calibrationChart(bins) {
    const wrap = h("div", { class: "calib" });
    (bins || []).forEach((b) => wrap.append(h("div", { class: "calib-col", title: `${num(b.from, 1)}–${num(b.to, 1)} n=${b.n}` }, h("div", { class: "calib-track" }, b.rate != null ? h("i", { style: `height:${b.rate * 100}%` }) : null, b.meanP != null ? h("u", { style: `bottom:${b.meanP * 100}%` }) : null), h("small", { text: num(b.to * 100) }))));
    return wrap;
  }
  async function viewPerformance(root) {
    root.append(sectionHead("PERFORMANCE", t("sec_perf"), h("button", { class: "outline-btn", type: "button", text: t("refresh"), onclick: () => route() })), h("div", { class: "notice", text: t("p_notice") }));
    const box = h("div", {}, spinner()); root.append(box);
    try {
      const d = await api("/api/performance");
      clear(box);
      const live = d.live;
      box.append(h("h3", { text: t("p_live") }));
      if (!live.evaluatedPredictions) box.append(empty("p_none"));
      for (const [m, v] of Object.entries(live.markets)) box.append(h("article", { class: "perf-card" }, h("div", { class: "perf-h" }, h("b", { text: marketName(m) }), chip(v.reliable ? t("p_reliable") : t("p_unreliable"), v.reliable ? "ok" : "wait")), h("div", { class: "kv-grid" }, kv(t("p_n"), num(v.n)), kv(t("p_brier"), num(v.brier, 4)), kv(t("p_logloss"), num(v.logLoss, 4)), kv(t("p_acc"), pct(v.accuracy))), h("small", { class: "muted", text: t("p_bins") }), calibrationChart(v.calibrationBins)));
      box.append(h("h3", { text: t("p_level_perf") }), h("div", { class: "kv-grid" }, ["A", "B"].map((l) => { const x = live.signals[l]; return h("article", { class: "perf-card" }, levelBadge(l), h("div", { class: "kv-grid" }, kv(t("p_n"), num(x.n)), kv(t("p_hit"), x.hitRate == null ? t("none") : pct(x.hitRate)), kv(t("p_roi"), x.roi?.value == null ? t("none") : pct(x.roi.value)), kv(t("p_clv"), t("none"))), chip(x.reliable ? t("p_reliable") : t("p_unreliable"), x.reliable ? "ok" : "wait")); })));
      const vb = d.valueBets;
      box.append(h("h3", { text: t("p_vb_title") }));
      if (!vb || !vb.bets) box.append(empty("p_vb_none"));
      else box.append(h("article", { class: "perf-card" }, h("div", { class: "kv-grid" }, kv(t("p_vb_bets"), num(vb.bets)), kv(t("p_hit"), pct(vb.hitRate)), kv(t("p_roi"), pct(vb.roi)), kv(t("p_vb_dd"), num(vb.maxDrawdown, 2)), kv(t("p_clv"), t("none"))), chip(vb.reliable ? t("p_reliable") : t("p_unreliable"), vb.reliable ? "ok" : "wait"), h("small", { class: "muted", text: vb.note || "" })));
      box.append(h("h3", { text: t("p_backtest") }));
      if (!d.backtest) box.append(empty("p_bt_none"));
      else {
        const r = d.backtest.metrics;
        box.append(h("article", { class: "perf-card" }, h("div", { class: "perf-h" }, chip(d.backtest.reliable ? t("p_reliable") : t("p_unreliable"), d.backtest.reliable ? "ok" : "wait"), h("small", { text: dt(d.backtest.created_at) })), h("small", { class: "muted", text: r.message || "" }),
          h("div", { class: "kv-grid" }, kv(t("d_sample"), `${num(r.split?.train?.n)} / ${num(r.split?.validation?.n)} / ${num(r.split?.test?.n)}`)),
          h("small", { class: "muted", text: t("bt_train_note") }),
          ["1X2", "TOTAL_GOALS", "BTTS"].map((m) => { const c = r.metrics?.calibrated?.[m]; return c ? h("div", { class: "kv-grid" }, h("b", { text: marketName(m) }), kv(t("p_brier"), num(c.brier, 4)), kv(t("p_logloss"), num(c.logLoss, 4)), kv(t("p_acc"), pct(c.accuracy))) : null; }),
          h("ul", { class: "flags" }, (r.caveats || []).map((c) => h("li", { text: c })))));
      }
    } catch (e) { clear(box).append(errorBox(e)); }
  }

  async function viewRules(root) {
    root.append(sectionHead("MODEL TRANSPARENCY", t("sec_rules")), h("div", { class: "notice", text: t("rules_intro") }));
    try {
      const meta = (S.meta ||= await api("/api/meta"));
      const w = meta.model.weights;
      root.append(h("h3", { text: t("rules_thresholds") }), h("div", { class: "kv-grid" }, kv("B", `${num(meta.model.thresholds.signal)} – ${num(meta.model.thresholds.levelA - 1)}`), kv("A", `${num(meta.model.thresholds.levelA)} – ${num(100)}`), kv("<", num(meta.model.thresholds.signal) + " → " + t("no_signal"))),
        h("h3", { text: t("rules_weights") }), h("div", { class: "factor-grid" }, Object.entries(w).map(([k, v]) => h("div", {}, h("b", { text: `${num(v * 100)}${ps()}` }), h("span", { text: t("c_" + k) })))),
        h("h3", { text: t("rules_policy") }), h("ul", { class: "flags" }, ["rules_p1", "rules_p2", "rules_p3", "rules_p4", "rules_p5", "rules_abs"].map((k) => h("li", { text: t(k) }))), h("p", { class: "detail-muted", text: `${t("model")}: ${meta.model.id}` }), h("p", { class: "disclaimer", text: t("disclaimer") }));
    } catch (e) { root.append(errorBox(e)); }
  }

  // ------------------------------------------------------------------ admin
  const tokenStore = { get: () => { try { return sessionStorage.getItem("epicore-admin") || ""; } catch { return ""; } }, set: (v) => { try { v ? sessionStorage.setItem("epicore-admin", v) : sessionStorage.removeItem("epicore-admin"); } catch { /* ignore */ } } };

  async function viewAdmin(root) {
    root.append(sectionHead("ADMIN", t("sec_admin")));
    if (!S.token) {
      const msg = h("div", { class: "notice", text: t("a_note") });
      const input = h("input", { type: "password", autocomplete: "off", placeholder: t("a_token_ph"), "aria-label": t("a_token") });
      const login = async () => {
        S.token = input.value.trim(); input.value = "";
        if (!S.token) return;
        try { await api("/admin/status", { admin: true }); tokenStore.set(S.token); route(); }
        catch (e) { S.token = ""; msg.className = "notice err"; msg.textContent = e.status === 429 ? t("a_locked") : e.status === 401 ? t("a_bad") : t("err_api"); }
      };
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") login(); });
      root.append(h("div", { class: "admin-login" }, h("h3", { text: t("a_login") }), msg, h("label", { class: "field" }, h("span", { text: t("a_token") }), input), h("button", { class: "primary-btn", type: "button", text: t("a_login_btn"), onclick: login })));
      return;
    }
    const out = h("pre", { class: "result", "aria-live": "polite", text: "" });
    const body = h("div", {}, spinner());
    root.append(h("div", { class: "admin-bar" }, h("button", { class: "outline-btn", type: "button", text: t("a_logout"), onclick: () => { S.token = ""; tokenStore.set(""); route(); } }), h("button", { class: "outline-btn", type: "button", text: t("refresh"), onclick: () => route() })), body);
    const A = (path, opts = {}) => api(path, { admin: true, ...opts });
    const act = async (label, fn) => {
      out.textContent = `${label}: ${t("a_running")}`;
      try { const r = await fn(); out.textContent = `${label}: ${t("a_done")}\n` + JSON.stringify(r, null, 2).slice(0, 6000); }
      catch (e) { out.textContent = `${label}: ${e.status ? e.status + " " : ""}${e.message}`; if (e.status === 401) { S.token = ""; tokenStore.set(""); route(); } }
    };
    try {
      const [st, comps, countries] = await Promise.all([A("/admin/status"), A("/admin/competitions"), A("/admin/countries")]);
      const o = st.overview, q = st.quota;
      clear(body);
      body.append(h("h3", { text: t("a_counts") }), h("div", { class: "kv-grid" }, [["a_matches", "matches"], ["a_teams", "teams"], ["a_comps", "competitions"], ["a_active_comps", "active_competitions"], ["a_signals", "signals"], ["a_runs", "analysis_runs"], ["a_results", "results"]].map(([k, f]) => kv(t(k), num(o.counts[f])))),
        h("h3", { text: t("a_quota") }), h("div", { class: "notice", text: t("a_quota_hint") }),
        h("div", { class: "quota" }, [[t("a_auto"), q.auto_used, q.auto_limit], [t("a_total"), q.total_used, q.total_limit]].map(([l, u, m]) => h("div", {}, h("div", { class: "quota-l" }, h("span", { text: l }), h("b", { text: `${num(u)} / ${num(m)}` })), bar(u, m, u / m > 0.85 ? "danger" : ""))), kv(t("a_manual"), num(q.manual_used))),
        h("h4", { text: t("a_by_task") }), h("div", { class: "kv-grid" }, Object.entries(q.task_budget).map(([k, cap]) => kv(k, `${num(q.by_task[k] || 0)} / ${num(cap)}`))),
        h("h3", { text: t("a_secrets") }), h("div", { class: "chips" }, Object.entries(st.secrets).map(([k, v]) => chip(`${k}: ${v ? t("a_set") : t("a_unset")}`, v ? "ok" : "wait"))),
        h("h3", { text: t("a_statuses") }), h("div", { class: "chips" }, o.statuses.map((s) => chip(`${statusLabel(s.status)}: ${num(s.n)}`, "st-" + s.status))));

      const country = h("input", { list: "countries", placeholder: t("a_country_ph"), maxlength: "60" });
      const season = h("input", { type: "number", placeholder: t("a_season_ph"), min: "1990", max: "2100" });
      const matchId = h("input", { placeholder: t("a_match_ph"), maxlength: "80" });
      const only = h("select", {}, [h("option", { value: "", text: t("all") }), ...["plan", "lineups", "analysis", "results", "evaluate", "sync", "stats"].map((v) => h("option", { value: v, text: v }))]);
      const apply = h("input", { type: "checkbox" });
      body.append(h("h3", { text: t("a_actions") }), h("datalist", { id: "countries" }, countries.countries.map((c) => h("option", { value: c.country }))),
        h("div", { class: "action-grid" },
          h("div", { class: "action" }, country, season, h("button", { class: "primary-btn", type: "button", text: t("a_sync_leagues"), onclick: () => act(t("a_sync_leagues"), async () => { const r = await A("/admin/sync-leagues", { method: "POST", body: { country: country.value.trim() || undefined, season: season.value ? Number(season.value) : undefined } }); S.comps = null; return r; }) })),
          h("div", { class: "action" }, h("button", { class: "primary-btn", type: "button", text: t("a_resolve"), onclick: () => act(t("a_resolve"), async () => { const r = await A("/admin/resolve-defaults", { method: "POST", body: {} }); S.comps = null; return r; }) })),
          h("div", { class: "action" }, only, h("button", { class: "primary-btn", type: "button", text: t("a_run_cron"), onclick: () => act(t("a_run_cron"), () => A("/admin/run-cron", { method: "POST", body: only.value ? { only: only.value } : {} })) }), h("button", { class: "outline-btn", type: "button", text: t("a_evaluate"), onclick: () => act(t("a_evaluate"), () => A("/admin/evaluate", { method: "POST", body: {} })) })),
          h("div", { class: "action" }, matchId, h("button", { class: "outline-btn", type: "button", text: t("a_scan"), onclick: () => act(t("a_scan"), () => A("/admin/lineup-scan", { method: "POST", body: { match_id: matchId.value.trim() } })) }), h("button", { class: "outline-btn", type: "button", text: t("a_analyze"), onclick: () => act(t("a_analyze"), () => A("/admin/run-analysis", { method: "POST", body: { match_id: matchId.value.trim() } })) })),
          h("div", { class: "action" }, h("label", { class: "check" }, apply, h("span", { text: t("a_apply") })), h("button", { class: "outline-btn", type: "button", text: t("a_backtest"), onclick: () => act(t("a_backtest"), async () => { const r = await A("/admin/backtest", { method: "POST", body: { apply: apply.checked } }); const x = r.result || {}; return { id: r.id, applied: r.applied, refused: r.refused, message: x.message, reliable: x.reliable, reasons: x.reasons, split: x.split && { eligible: x.split.eligible, train: x.split.train?.n, validation: x.split.validation?.n, test: x.split.test?.n }, calibration: x.calibration && Object.fromEntries(Object.entries(x.calibration).map(([k, v]) => [k, { fitted: v.fitted, temperature: v.temperature, n: v.n }])) }; }) })),
          h("div", { class: "action" }, h("button", { class: "outline-btn", type: "button", text: t("a_schema"), onclick: () => act(t("a_schema"), async () => { const r = await A("/admin/schema-check"); const bad = Object.entries(r.tables).filter(([, v]) => !v.exists || v.missing_columns.length || v.pk_not_text).map(([k, v]) => ({ table: k, exists: v.exists, missing: v.missing_columns, pk: v.primary_key })); return { summary: r.ok && !bad.length ? t("a_schema_ok") : t("a_schema_bad"), problems: bad }; }) }))),
        h("h3", { text: t("a_result") }), out,
        h("h3", { text: t("a_comps_table") }), h("div", { class: "table-wrap" }, h("table", {}, h("thead", {}, h("tr", {}, ["a_comps", "f_country", "tier", "leagues_active", "a_sync_fx"].map((k) => h("th", { text: t(k) })))), h("tbody", {}, comps.competitions.map((c) => h("tr", {},
          h("td", { text: c.name }), h("td", { text: c.country || "" }),
          h("td", {}, h("select", { "aria-label": t("tier"), onchange: (e) => act(t("tier"), () => A("/admin/competitions", { method: "POST", body: { competition: c.id, tier: Number(e.target.value) } })) }, [1, 2, 3].map((n) => h("option", { value: n, text: num(n), selected: c.tier === n })))),
          h("td", {}, h("button", { class: "outline-btn", type: "button", text: c.is_active ? "✓" : "✕", "aria-pressed": String(!!c.is_active), onclick: () => act(t("a_toggle"), async () => { const r = await A("/admin/competitions", { method: "POST", body: { competition: c.id, is_active: !c.is_active } }); S.comps = null; route(); return r; }) })),
          h("td", {}, h("button", { class: "outline-btn", type: "button", text: t("a_sync_fx"), onclick: () => act(t("a_sync_fx"), () => A("/admin/sync-fixtures", { method: "POST", body: { competition: c.id } })) }))))))),
        h("h3", { text: t("a_cron") }), h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, o.crons.map((c) => { const d = parseJson(c.details_json); return h("tr", {}, h("td", { text: dt(c.started_at) }), h("td", {}, chip(c.status, c.status === "ok" ? "ok" : "wait")), h("td", { text: d && d.d1_queries != null ? `D1: ${num(d.d1_queries)}` : "" })); })))),
        h("h3", { text: t("a_errors") }), o.errors.length ? h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, o.errors.map((e) => h("tr", {}, h("td", { text: dt(e.started_at) }), h("td", { text: (parseJson(e.details_json)?.errors || []).map((x) => `${x.step}:${x.code}`).join(", ") }))))) ) : h("div", { class: "notice", text: t("a_none_err") }),
        h("h3", { text: t("a_usage") }), h("div", { class: "table-wrap" }, h("table", {}, h("tbody", {}, o.usage.map((u) => h("tr", {}, h("td", { text: dt(u.requested_at) }), h("td", { text: u.endpoint }), h("td", { text: `${u.response_status} ${u.cache_status}` }), h("td", { text: num(u.response_count) })))))));
    } catch (e) {
      if (e.status === 401) { S.token = ""; tokenStore.set(""); route(); return; }
      clear(body).append(errorBox(e));
    }
  }

  // ------------------------------------------------------------------ chrome: nav, router, theme, language
  const NAV = [["dashboard", "⌂", "nav_dashboard"], ["signals", "◈", "nav_signals"], ["matches", "◫", "nav_matches"], ["performance", "▥", "nav_performance"]];
  const MORE = [["leagues", "more_leagues"], ["ranking", "more_ranking"], ["valuebets", "more_valuebets"], ["history", "more_history"], ["rules", "more_rules"], ["admin", "more_admin"]];
  const VIEWS = { dashboard: viewDashboard, signals: viewSignals, matches: viewMatches, leagues: viewLeagues, ranking: viewRanking, valuebets: viewValueBets, history: viewHistory, performance: viewPerformance, rules: viewRules, admin: viewAdmin };

  function renderNav() {
    const nav = clear($("nav"));
    NAV.forEach(([id, icon, key]) => nav.append(h("a", { href: `#/${id}`, class: S.view === id ? "active" : "", "aria-current": S.view === id ? "page" : null }, h("span", { class: "ico", text: icon }), h("span", { text: t(key) }))));
    nav.append(h("a", { href: "#/more", class: MORE.some(([id]) => id === S.view) ? "active" : "", onclick: (e) => { e.preventDefault(); openMore(); } }, h("span", { class: "ico", text: "⋯" }), h("span", { text: t("nav_more") })));
  }
  function openMore() {
    const box = clear($("dialogContent"));
    box.append(h("h2", { text: t("nav_more") }), h("div", { class: "more-list" }, MORE.map(([id, key]) => h("a", { class: "more-item", href: `#/${id}`, onclick: () => $("dialog").close(), text: t(key) }))));
    $("dialog").showModal();
  }
  let routeSeq = 0;
  async function route() {
    const name = (location.hash.replace(/^#\/?/, "").split("?")[0]) || "dashboard";
    S.view = VIEWS[name] ? name : "dashboard";
    // Each navigation renders into its OWN container; a slow earlier view keeps writing into a detached node.
    const seq = ++routeSeq, root = h("div", { class: "view" });
    clear($("app")).append(root);
    renderNav();
    document.title = `EPICORE | ${t("nav_" + S.view) === "nav_" + S.view ? t("more_" + S.view) : t("nav_" + S.view)}`;
    try { await VIEWS[S.view](root); } catch (e) { if (seq === routeSeq) root.append(errorBox(e)); }
    if (seq === routeSeq) window.scrollTo({ top: 0 });
  }
  function applyLang(lang, persist) {
    S.lang = lang === "en" ? "en" : "fa";
    document.documentElement.lang = S.lang; document.documentElement.dir = S.lang === "fa" ? "rtl" : "ltr";
    $("langBtn").textContent = S.lang === "fa" ? "EN" : "FA"; $("langBtn").setAttribute("aria-label", S.lang === "fa" ? "Switch to English" : "تغییر به فارسی");
    document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
    setConn($("connection").classList.contains("online"));
    if (persist) { try { localStorage.setItem("epicore-lang", S.lang); } catch { /* ignore */ } }
  }
  function applyTheme(theme, persist) {
    S.theme = theme === "blue" ? "blue" : "green";
    document.documentElement.dataset.theme = S.theme;
    document.querySelector('meta[name="theme-color"]').setAttribute("content", S.theme === "blue" ? "#050b24" : "#04140c");
    $("themeBtn").setAttribute("aria-label", S.theme === "blue" ? "Night mode (blue)" : "Day mode (green)"); $("themeBtn").textContent = S.theme === "blue" ? "☾" : "☀";
    if (persist) { try { localStorage.setItem("epicore-theme", S.theme); } catch { /* ignore */ } }
  }
  function init() {
    let lang = "fa", theme = null;
    try { lang = localStorage.getItem("epicore-lang") || "fa"; theme = localStorage.getItem("epicore-theme"); } catch { /* storage unavailable */ }
    if (theme !== "green" && theme !== "blue") {
      const hour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Tehran", hour: "2-digit", hourCycle: "h23" }).format(new Date()));
      theme = hour >= 7 && hour < 19 ? "green" : "blue"; // day = green, night = blue
    }
    S.token = tokenStore.get();
    applyTheme(theme, false); applyLang(lang, false); setConn(false);
    $("connText").textContent = t("connecting");
    $("themeBtn").addEventListener("click", () => applyTheme(S.theme === "blue" ? "green" : "blue", true));
    $("langBtn").addEventListener("click", () => { applyLang(S.lang === "fa" ? "en" : "fa", true); S.comps = null; route(); });
    $("closeDialog").addEventListener("click", () => $("dialog").close());
    $("dialog").addEventListener("click", (e) => { if (e.target === $("dialog")) $("dialog").close(); });
    window.addEventListener("hashchange", route);
    route();
  }
  init();
})();
