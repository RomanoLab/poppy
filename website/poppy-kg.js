/* poppy-kg.js — client for the full POPPy knowledge graph (window.POPPY_KG).
 *
 * The whole ontology is exported (scripts/export_website_data.py) as static, sharded JSON under
 * data/kg/, so any entity — plant, compound, target, effect, trial, paper — can be searched and
 * opened with one or two small fetches and no backend:
 *
 *   data/kg/meta.json        counts, predicate table, role codes, featured ids
 *   data/kg/s/<key>.json     search shards: key = first 2 chars of each name token
 *                            entry = [id, label, roleCode, degree, alt]
 *   data/kg/e/<b>.json       entity shards: b = djb2(id) & (ENTITY_SHARDS-1)
 *                            record = {l, r, n, k, c?, syn?, p?, doi?, nct?, lic?, bio?, x?, big?}
 *                            x = neighbours [predIdx, id, label, roleCode, degree, out(1)/in(0),
 *                                            src, q, note?] — src/q are bitmasks (meta.sources,
 *                                            meta.qualifiers); note = e.g. a trial's phase
 *   data/kg/big/<id>.json    full record for very high-degree entities (shard copy has big:1)
 *
 * inject(id, rec) loads one entity's neighbourhood into window.POPPY.NODES/EDGES so the shared
 * helpers in ontology-data.js and the renderer in graph.js work unchanged. */
(function () {
  "use strict";

  var BASE = "data/kg/";
  var ROLE_BY_CODE = { P: "Plant", C: "Compound", T: "Target", E: "Effect", R: "Citation", O: "Other" };

  function djb2(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) & 0xffffffff;
    return h >>> 0;
  }
  function getJSON(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status + " for " + url);
      return r.json();
    });
  }

  var metaP = null;
  function meta() {
    if (!metaP) metaP = getJSON(BASE + "meta.json");
    return metaP;
  }

  // ── names → search keys (must mirror norm()/tokens() in export_website_data.py) ──
  function norm(s) {
    return String(s || "")
      .normalize("NFKD").replace(/[̀-ͯ]/g, "")
      .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  }
  function tokens(s) { var n = norm(s); return n ? n.split(" ") : []; }
  // crowded 2-char prefixes are split into 3-char shards (meta.search_split); their 2-char
  // file keeps only the best-connected entries, which is what a 2-letter query should show
  function shardKey(tok, m) {
    var k = tok.slice(0, 2);
    return (tok.length >= 3 && m.search_split.indexOf(k) !== -1) ? tok.slice(0, 3) : k;
  }

  var searchCache = {};
  function searchShard(key) {
    if (!searchCache[key]) {
      searchCache[key] = getJSON(BASE + "s/" + encodeURIComponent(key) + ".json").catch(function () { return []; });
    }
    return searchCache[key];
  }

  // Identifiers that map straight to an entity id (mirrors sanitize_for_uri in the rebuild):
  // a DOI → Paper_<doi>, an NCT number → ClinicalTrial_CT_<NCT>.
  function directId(q) {
    q = String(q || "").trim();
    var doi = q.replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "");
    if (/^10\.\d{4,9}\/\S+$/.test(doi)) {
      return "Paper_" + doi.toLowerCase().replace(/[^A-Za-z0-9_.\-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 200);
    }
    var nct = q.match(/^NCT\d{8}$/i);
    if (nct) return "ClinicalTrial_CT_" + q.toUpperCase();
    return null;
  }
  function directHit(q) {
    var id = directId(q);
    if (!id) return Promise.resolve(null);
    return get(id).then(function (rec) {
      return rec ? { id: id, name: rec.l, role: ROLE_BY_CODE[rec.r] || "Other", deg: rec.n || 0, alt: "", viaAlt: false, s: 0 } : null;
    }).catch(function () { return null; });
  }

  // Every query token must prefix-match some token of the label (or alt name).
  // Rank: exact label > label starts with query > word-prefix match; then by degree.
  function search(q, limit) {
    limit = limit || 10;
    if (directId(q)) return directHit(q).then(function (h) { return { list: h ? [h] : [], total: h ? 1 : 0 }; });
    var qt = tokens(q);
    if (!qt.length || qt[0].length < 2) return Promise.resolve({ list: [], total: 0 });
    var nq = qt.join(" ");
    return meta().then(function (m) { return searchShard(shardKey(qt[0], m)); }).then(function (entries) {
      var hits = [], seen = {};
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i];
        if (seen[e[0]]) continue;
        var nl = norm(e[1]), na = e[4] ? norm(e[4]) : "";
        var score = rank(nl, nq, qt);
        var viaAlt = false;
        if (score < 0 && na) { score = rank(na, nq, qt); viaAlt = score >= 0; if (viaAlt) score += 0.5; }
        if (score < 0) continue;
        seen[e[0]] = true;
        hits.push({ id: e[0], name: e[1], role: ROLE_BY_CODE[e[2]] || "Other", deg: e[3] || 0,
                    alt: e[4] || "", viaAlt: viaAlt, s: score });
      }
      hits.sort(function (a, b) { return (a.s - b.s) || (b.deg - a.deg) || a.name.localeCompare(b.name); });
      return { list: hits.slice(0, limit), total: hits.length };
    });
  }
  function rank(nl, nq, qt) {
    if (nl === nq) return 0;
    if (nl.indexOf(nq) === 0) return 1;
    var lt = nl.split(" ");
    for (var i = 0; i < qt.length; i++) {
      var ok = false;
      for (var j = 0; j < lt.length; j++) if (lt[j].indexOf(qt[i]) === 0) { ok = true; break; }
      if (!ok) return -1;
    }
    return 2;
  }

  // ── entity records ──
  var shardCache = {}, recCache = {};
  function get(id) {
    if (recCache[id]) return recCache[id];
    recCache[id] = meta().then(function (m) {
      var b = djb2(id) & (m.entity_shards - 1);
      if (!shardCache[b]) shardCache[b] = getJSON(BASE + "e/" + b + ".json");
      return shardCache[b];
    }).then(function (shard) {
      var rec = shard[id];
      if (!rec) return null;
      if (rec.big) return getJSON(BASE + "big/" + encodeURIComponent(id) + ".json");
      return rec;
    }).catch(function (err) { delete recCache[id]; throw err; });
    return recCache[id];
  }

  // Resolve free text (an id, an exact name, or a partial name) to an entity id.
  function resolve(q) {
    q = String(q || "").trim();
    if (!q) return Promise.resolve(null);
    var asId = /^[A-Za-z0-9_.:\-]+$/.test(q)
      ? get(q).catch(function () { return null; }) : Promise.resolve(null);
    return asId.then(function (rec) {
      if (rec) return q;
      return search(q, 50).then(function (r) { return r.list.length ? r.list[0].id : null; });
    });
  }

  // Load one entity's neighbourhood into window.POPPY so the existing helpers render it.
  function inject(id, rec, m) {
    var P = window.POPPY, N = P.NODES, E = P.EDGES;
    Object.keys(N).forEach(function (k) { delete N[k]; });
    E.length = 0;
    N[id] = toNode(id, rec.l, rec.r, rec.n, rec);
    (rec.x || []).forEach(function (t) {
      var pred = m.preds[t[0]] || "relatedTo", nid = t[1];
      if (!N[nid]) N[nid] = toNode(nid, t[2], t[3], t[4]);
      if (t[8]) N[nid].note = t[8];
      var e = { s: id, t: nid, p: pred, src: t[6] || 0, q: t[7] || 0 };
      if (!t[5]) { e.s = nid; e.t = id; }
      E.push(e);
    });
  }
  function toNode(id, label, roleCode, deg, rec) {
    var n = { id: id, label: label || id, role: ROLE_BY_CODE[roleCode] || "Other", deg: deg || 0 };
    if (rec) {
      if (rec.c) n.common = rec.c;
      if (rec.syn) n.syn = rec.syn;
      if (rec.k) n.kind = rec.k;
      if (rec.lic) n.lic = rec.lic;
      if (rec.bio) n.bio = rec.bio;
      if (rec.p) n.props = rec.p;
      if (rec.doi) n.doi = rec.doi;
      if (rec.nct) n.nct = rec.nct;
      if (rec.xt) n.truncated = rec.xt;
    }
    return n;
  }

  window.POPPY_KG = {
    meta: meta, search: search, get: get, resolve: resolve, inject: inject,
    ROLE_BY_CODE: ROLE_BY_CODE, norm: norm, djb2: djb2
  };
})();
