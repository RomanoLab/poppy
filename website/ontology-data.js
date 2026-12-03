/* ============================================================================
 * POPPy — shared ontology data + graph helpers   (window.POPPY)
 * ----------------------------------------------------------------------------
 * This is the SINGLE source of truth for the connection graph shown on the
 * Home page and the register listed on the Explore page.
 *
 * NODES/EDGES hold the neighbourhood currently in view, loaded from the full
 * knowledge graph by poppy-kg.js (POPPY_KG.inject). Shape:
 *     NODES[id] = { label, role, common?, props? }
 *       role  ∈ "Plant" | "Compound" | "Target" | "Effect" | "Citation"
 *       props = ordered list of [ propertyLabel, value ] pairs — the entity's
 *               data/datatype properties (hasMolecularFormula, hasGeography, …).
 *               Rendered automatically in the Explore subject block; omit or
 *               leave empty and the attributes panel simply doesn't appear.
 *     EDGES = [ { s: sourceId, t: targetId, p: predicate }, … ]   ← the connections
 *
 * Everything else (colours, display names, neighbourhood expansion, search)
 * derives from those two structures.
 * ==========================================================================*/
(function () {
  "use strict";

  // Internal role  →  on-screen concept colour
  var ROLE_COLOR = {
    Plant: "#009E73", Compound: "#0072B2", Target: "#E69F00",
    Effect: "#CC79A7", Citation: "#777", Other: "#888"
  };

  // Internal role  →  display name used in the UI (matches the graph legend)
  var ROLE_LABEL = {
    Plant: "Plant", Compound: "Chemical", Target: "Target",
    Effect: "Therapeutic", Citation: "Research", Other: "Other"
  };

  // Order concepts appear in the Explore register
  var ROLE_ORDER = ["Plant", "Compound", "Target", "Effect", "Citation", "Other"];

  // Filled at runtime from the full knowledge graph (poppy-kg.js → POPPY_KG.inject): the
  // neighbourhood of the entity currently in view. Nothing is hard-coded here any more.
  var NODES = {};
  var EDGES = [];

  // ── helpers (read NODES/EDGES through the live window.POPPY object so a
  //    later data swap is picked up without re-binding) ───────────────────────
  function D() { return window.POPPY; }

  // total number of relationships touching an entity (its degree in the graph)
  function connectionCount(id) {
    // entities loaded from the full KG (poppy-kg.js) carry their true degree
    var node = D().NODES[id];
    if (node && typeof node.deg === "number") return node.deg;
    var E = D().EDGES, n = 0;
    for (var i = 0; i < E.length; i++) if (E[i].s === id || E[i].t === id) n++;
    return n;
  }

  // the connected sub-graph around an entity (2 hops, so all concept types show)
  function neighborhood(centerId) {
    var N = D().NODES, E = D().EDGES;
    var center = N[centerId];
    if (!center) return null;
    var visited = {};
    visited[centerId] = true;
    function expand(id) {
      for (var i = 0; i < E.length; i++) {
        if (E[i].s === id) visited[E[i].t] = true;
        if (E[i].t === id) visited[E[i].s] = true;
      }
    }
    expand(centerId);
    var ring = Object.keys(visited);
    for (var r = 0; r < ring.length; r++) if (ring[r] !== centerId) expand(ring[r]);

    var ids = Object.keys(visited).filter(function (id) { return N[id]; });
    var nodes = ids.map(function (id) {
      var o = { id: id }; for (var k in N[id]) o[k] = N[id][k]; return o;
    });
    var edges = E.filter(function (e) { return visited[e.s] && visited[e.t]; })
      .map(function (e, i) {
        return { id: "e" + i + "-" + e.s + "-" + e.t, source: e.s, target: e.t, predicate: e.p };
      });
    return { center: centerId, label: center.label, common: center.common, role: center.role, nodes: nodes, edges: edges };
  }

  // direct relationships of an entity, each annotated with direction + the
  // predicate phrase — used to build the Explore register
  function relationsOf(centerId) {
    var N = D().NODES, E = D().EDGES;
    if (!N[centerId]) return [];
    var out = [];
    for (var i = 0; i < E.length; i++) {
      var e = E[i];
      if (e.s === centerId && N[e.t]) out.push({ id: e.t, predicate: e.p, dir: "out", src: e.src || 0, q: e.q || 0 });
      else if (e.t === centerId && N[e.s]) out.push({ id: e.s, predicate: e.p, dir: "in", src: e.src || 0, q: e.q || 0 });
    }
    // de-dupe (same neighbour reachable by >1 predicate keeps the first; sources are merged)
    var seen = {}, uniq = [];
    for (var j = 0; j < out.length; j++) {
      var r = out[j];
      if (seen[r.id]) { seen[r.id].src |= r.src; seen[r.id].q |= r.q; continue; }
      seen[r.id] = r; uniq.push(r);
    }
    return uniq;
  }

  function findByLabel(query) {
    var N = D().NODES;
    var q = String(query || "").toLowerCase().trim();
    if (!q) return null;
    if (N[q]) return q;                       // allow raw id (used by ?q= links)
    var id;
    for (id in N) {
      if (N[id].label.toLowerCase() === q) return id;
      if (N[id].common && N[id].common.toLowerCase() === q) return id;
    }
    for (id in N) {
      if (N[id].label.toLowerCase().indexOf(q) !== -1) return id;
      if (N[id].common && N[id].common.toLowerCase().indexOf(q) !== -1) return id;
    }
    return null;
  }

  function prettyPredicate(p) {
    return String(p || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  }

  window.POPPY = {
    NODES: NODES,
    EDGES: EDGES,
    ROLE_COLOR: ROLE_COLOR,
    ROLE_LABEL: ROLE_LABEL,
    ROLE_ORDER: ROLE_ORDER,
    connectionCount: connectionCount,
    neighborhood: neighborhood,
    relationsOf: relationsOf,
    findByLabel: findByLabel,
    prettyPredicate: prettyPredicate
  };
})();
