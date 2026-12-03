    (function () {
      "use strict";
      var P = window.POPPY;
      var NODES = P.NODES, ROLE_COLOR = P.ROLE_COLOR, ROLE_LABEL = P.ROLE_LABEL, ROLE_ORDER = P.ROLE_ORDER;

      var root = document.getElementById("register-root");
      var msg = document.getElementById("reg-msg");
      var input = document.getElementById("reg-search");
      var currentId = null;
      var KG = window.POPPY_KG;
      var ROW_CAP = 100;           // rows shown per concept group before "show all"
      var expanded = {};           // role -> true once the user asked for every row

      // ── full knowledge graph: resolve any entity (plant, compound, target, effect, trial,
      //    paper) and load its neighbourhood from the sharded data layer (poppy-kg.js) ──
      var loadSeq = 0;
      function loadEntity(id, opts) {
        opts = opts || {};
        var seq = ++loadSeq;
        msg.textContent = "Loading…";
        root.innerHTML = '<section class="register"><div class="reg-empty">Loading…</div></section>';
        currentId = null;   // don't let stale data linger while shards load
        return Promise.all([KG.get(id), KG.meta()]).then(function (r) {
          if (seq !== loadSeq) return;          // a newer request superseded this one
          var rec = r[0];
          if (!rec) { msg.textContent = 'No entry for "' + id + '".'; renderEmpty(); return; }
          KG.inject(id, rec, r[1]);
          expanded = {};
          render(id, opts);
        }).catch(function () {
          if (seq === loadSeq) msg.textContent = "Could not load this entry — please try again.";
        });
      }
      function lookup(q) {
        var query = (q || input.value || "").trim();
        if (!query) { msg.textContent = "Type a name to look up."; return; }
        msg.textContent = "Searching…";
        KG.resolve(query).then(function (id) {
          if (id) loadEntity(id);
          else msg.textContent = 'No entry for "' + query + '".';
        }).catch(function () { msg.textContent = "Search is unavailable right now — please try again."; });
      }


      // ── CSV export — the focused entity's neighbourhood as a triple table.
      //    (subject, predicate, object, object_type) keeps the connections
      //    intact: each relationship is one row in true direction, and the
      //    entity's own data properties are emitted as `literal` triples. ──
      function csvCell(v) {
        v = String(v == null ? "" : v);
        return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }
      function buildCSV(id) {
        var subject = NODES[id];
        if (!subject) return "";
        var rows = [["subject", "predicate", "object", "object_type"]];
        (subject.props || []).forEach(function (p) { rows.push([subject.label, p[0], p[1], "literal"]); });
        if (subject.role === "Citation" && subject.doi) rows.push([subject.label, "hasDOI", subject.doi, "literal"]);
        P.relationsOf(id).forEach(function (rel) {
          var other = NODES[rel.id];
          if (!other) return;
          if (rel.dir === "out") rows.push([subject.label, rel.predicate, other.label, ROLE_LABEL[other.role] || other.role]);
          else rows.push([other.label, rel.predicate, subject.label, ROLE_LABEL[subject.role] || subject.role]);
        });
        return rows.map(function (r) { return r.map(csvCell).join(","); }).join("\r\n");
      }
      function downloadCSV(id) {
        var subject = NODES[id];
        if (!subject) return;
        var blob = new Blob([buildCSV(id)], { type: "text/csv;charset=utf-8;" });
        var url = URL.createObjectURL(blob);
        var slug = String(subject.label || "entity").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        var a = document.createElement("a");
        a.href = url; a.download = "poppy-" + slug + ".csv";
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      }
      // delegate (root persists across re-renders)
      root.addEventListener("click", function (e) {
        if (e.target.closest("#dl-csv") && currentId) { downloadCSV(currentId); return; }
        var more = e.target.closest("[data-expand]");
        if (more && currentId) { expanded[more.getAttribute("data-expand")] = true; render(currentId, { keepScroll: true }); return; }
        var link = e.target.closest("a.name-link[data-id]");
        if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
          e.preventDefault(); loadEntity(link.getAttribute("data-id"));
        }
      });

      function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

      // name cell: italic Latin binomial for plants, roman for everything else,
      // with the vernacular name appended in umber when present.
      function nameCell(n) {
        var latin = n.role === "Plant"
          ? '<span class="latin">' + esc(n.label) + '</span>'
          : esc(n.label);
        var vern = n.common ? '<span class="vern">' + esc(n.common) + '</span>' : "";
        return latin + vern;
      }

      // DOI link (research/citation entities only) — resolves at doi.org
      function doiLink(n) {
        if (n.role !== "Citation") return "";
        if (n.doi) return '<a class="doi-link" href="https://doi.org/' + esc(n.doi) + '" target="_blank" rel="noopener">doi:'
             + esc(n.doi) + '<span class="ext">\u2197</span></a>';
        if (n.nct) return '<a class="doi-link" href="https://clinicaltrials.gov/study/' + esc(n.nct) + '" target="_blank" rel="noopener">ClinicalTrials.gov '
             + esc(n.nct) + '<span class="ext">\u2197</span></a>';
        return "";
      }
      // attribute value: external identifiers become links, everything else is text
      function attrValue(v) {
        v = String(v);
        if (/^https?:\/\//.test(v)) {
          var m = v.match(/(?:CHEBI_|compound\/|drugs\/|entry\/|id=)?([A-Za-z]*\d[\w.]*)$/);
          var txt = v.indexOf("CHEBI_") !== -1 ? "CHEBI:" + v.split("CHEBI_")[1] : (m ? m[1] : v);
          return '<a href="' + esc(v) + '" target="_blank" rel="noopener">' + esc(txt) + '<span class="ext">\u2197</span></a>';
        }
        return esc(v);
      }

      // Inline multiomics tags — surfaces the NCBI gene-layer attributes
      // (gene symbol, protein, UniProt) right in a target's register row, with
      // the gene symbol linking out to its NCBI Gene record. Reads whatever the
      // ontology recorded in props, so it lights up automatically per entity.
      function propVal(n, key) {
        if (!n.props) return null;
        for (var i = 0; i < n.props.length; i++) {
          if (String(n.props[i][0]).toLowerCase() === key.toLowerCase()) return n.props[i][1];
        }
        return null;
      }
      function geneTags(n) {
        var gene = propVal(n, "hasGene");
        var protein = propVal(n, "hasProtein");
        var uniprot = propVal(n, "hasUniProt");
        if (!gene && !protein && !uniprot) return "";
        var tags = [];
        if (gene) {
          tags.push('<a class="gtag gtag-gene" href="https://www.ncbi.nlm.nih.gov/gene/?term='
            + encodeURIComponent(gene) + '%5Bsym%5D" target="_blank" rel="noopener" title="NCBI Gene">'
            + '<span class="gk">gene</span>' + esc(gene) + '<span class="ext">\u2197</span></a>');
        }
        if (protein) tags.push('<span class="gtag"><span class="gk">protein</span>' + esc(protein) + '</span>');
        if (uniprot) {
          tags.push('<a class="gtag" href="https://www.uniprot.org/uniprotkb/' + encodeURIComponent(uniprot)
            + '/entry" target="_blank" rel="noopener" title="UniProt"><span class="gk">uniprot</span>' + esc(uniprot) + '<span class="ext">\u2197</span></a>');
        }
        return '<div class="gtags">' + tags.join("") + '</div>';
      }

      function setSubjectURL(id) {
        try { history.replaceState(null, "", "Explore.html?q=" + encodeURIComponent(id)); } catch (e) {}
      }

      function render(id, opts) {
        opts = opts || {};
        var subject = NODES[id];
        if (!subject) { renderEmpty(); return; }
        currentId = id;
        msg.textContent = "";
        input.value = subject.label;
        setSubjectURL(id);

        var relations = P.relationsOf(id);
        var totalConn = P.connectionCount(id);

        // group related entities by concept type
        var groups = {};
        relations.forEach(function (rel) {
          var n = NODES[rel.id];
          if (!n) return;
          (groups[n.role] = groups[n.role] || []).push(rel);
        });

        var subjColor = ROLE_COLOR[subject.role] || ROLE_COLOR.Other;
        var html = "";

        // ── subject block ──
        html += '<section class="subject">';
        html += '<div class="subject-top">';
        html += '<div class="subject-text">';
        html += '<span class="subject-type"><span class="swatch" style="background:' + subjColor + '"></span>'
              + '<span class="mono-cap" style="opacity:0.85">' + esc(ROLE_LABEL[subject.role] || subject.role) + '</span></span>';
        html += '<h1>' + esc(subject.label) + '</h1>';
        if (subject.common) html += '<div class="common">' + esc(subject.common) + '</div>';
        if (subject.role === "Citation" && (subject.doi || subject.nct)) {
          html += '<div class="doi">' + doiLink(subject) + '</div>';
        }
        if (subject.role === "Target") html += geneTags(subject);
        html += '<div class="meta">';
        html += '<span class="count"><b>' + totalConn + '</b> direct connection' + (totalConn === 1 ? "" : "s") + ' across ' + Object.keys(groups).length + ' concept' + (Object.keys(groups).length === 1 ? "" : "s") + '</span>';
        html += '<button class="dl-link" id="dl-csv" type="button">Download as CSV ↓</button>';
        html += '</div>';
        html += '</div>'; // .subject-text

        // specimen plate — Wikimedia photo (plants) or PubChem 2D structure (compounds)
        if (subject.role === "Plant" || subject.role === "Compound") {
          var capText = subject.role === "Plant" ? "Photograph · Wikimedia Commons" : "2D structure · PubChem";
          var fallText = subject.role === "Plant" ? "No specimen photograph found" : "No structure diagram found";
          html += '<figure class="subject-media is-loading" id="subject-media" data-kind="' + subject.role + '">'
                + '<div class="plate"><span class="plate-fallback">' + fallText + '</span>'
                + '<img alt="' + esc(subject.label) + '" referrerpolicy="no-referrer"></div>'
                + '<figcaption class="src-cap">' + capText + '</figcaption>'
                + '</figure>';
        }
        html += '</div>'; // .subject-top

        // ── recorded data properties (datatype attributes) ──
        if (subject.props && subject.props.length) {
          html += '<div class="attrs">';
          html += '<div class="attrs-head">Recorded attributes</div>';
          html += '<div class="attrs-list">';
          subject.props.forEach(function (pair) {
            if (pair[0] === "hasGene" || pair[0] === "hasUniProt" || pair[0] === "hasProtein") return;
            html += '<div class="attrs-row"><div class="k">' + esc(pair[0]) + '</div><div class="v">' + attrValue(pair[1]) + '</div></div>';
          });
          html += '</div>';
          html += '</div>';
        }
        html += '</section>';

        // ── knowledge-graph view of this entity (shared graph.js) ──
        html += '<section class="reg-graph"><div class="reg-graph-cap" id="reg-graph-cap"></div><div class="reg-graph-canvas" id="reg-graph"></div></section>';

        // ── register groups ──
        html += '<section class="register">';
        if (!relations.length) {
          html += '<div class="reg-empty">No recorded connections for this entity yet.</div>';
        } else {
          ROLE_ORDER.forEach(function (role) {
            var rows = groups[role];
            if (!rows || !rows.length) return;
            var color = ROLE_COLOR[role] || ROLE_COLOR.Other;
            html += '<div class="reg-group">';
            html += '<div class="reg-group-head">'
                  + '<span class="swatch" style="background:' + color + '"></span>'
                  + '<span class="concept">' + esc(ROLE_LABEL[role] || role) + '</span>'
                  + '<span class="tally">' + rows.length + ' linked</span>'
                  + '</div>';

            // best-connected first (then alphabetical); long groups are capped until expanded
            rows.sort(function (a, b) {
              return (P.connectionCount(b.id) - P.connectionCount(a.id)) || NODES[a.id].label.localeCompare(NODES[b.id].label);
            });
            var shown = expanded[role] ? rows : rows.slice(0, ROW_CAP);

            shown.forEach(function (rel) {
              var n = NODES[rel.id];
              var pred = P.prettyPredicate(rel.predicate);
              var arrow = rel.dir === "out" ? "▸" : "◂";
              var conn = P.connectionCount(rel.id);
              html += '<div class="reg-row">';
              html += '<div class="pred"><span class="arrow">' + arrow + '</span> ' + esc(pred) + '</div>';
              html += '<div class="name"><a class="name-link" data-id="' + esc(rel.id) + '" href="Explore.html?q=' + encodeURIComponent(rel.id) + '">' + nameCell(n) + '</a>' + (doiLink(n) ? '<br>' + doiLink(n) : '') + geneTags(n) + '</div>';
              html += '<div class="conn"><span class="dot" style="background:' + color + '"></span>' + conn + ' connection' + (conn === 1 ? "" : "s") + '</div>';
              html += '</div>';
            });
            if (shown.length < rows.length) {
              html += '<div class="reg-row reg-more"><button type="button" class="dl-link" data-expand="' + role + '">Show all '
                    + rows.length.toLocaleString() + ' ' + esc((ROLE_LABEL[role] || role).toLowerCase()) + ' entries ↓</button></div>';
            }
            html += '</div>';
          });
        }
        html += '</section>';

        var y = window.scrollY;
        root.innerHTML = html;
        renderGraph(id, subject);
        window.scrollTo({ top: opts.keepScroll ? y : 0, behavior: "auto" });
        resolveMedia(subject);
      }

      // ── interactive knowledge graph for the focused entity (shared graph.js) ──
      function onGraphNode(nid) { if (nid !== currentId) loadEntity(nid); }   // refocus in-page
      function trimSub(sub, max) {   // cap neighbours so high-degree entities stay readable
        var c = sub.center, neigh = sub.nodes.filter(function (n) { return n.id !== c; });
        if (neigh.length <= max) return 0;
        // sample across concepts (best-connected of each first) so one type can't crowd out the rest
        neigh.sort(function (a, b) { return P.connectionCount(b.id) - P.connectionCount(a.id); });
        var byRole = {}, roles = [];
        neigh.forEach(function (n) { if (!byRole[n.role]) { byRole[n.role] = []; roles.push(n.role); } byRole[n.role].push(n); });
        var keep = {}, k = 0; keep[c] = true;
        for (var i = 0; k < max && i < neigh.length; i++) {
          roles.forEach(function (r) { if (k < max && byRole[r][i]) { keep[byRole[r][i].id] = true; k++; } });
        }
        sub.nodes = sub.nodes.filter(function (n) { return keep[n.id]; });
        sub.edges = sub.edges.filter(function (e) { return keep[e.source] && keep[e.target]; });
        return neigh.length - max;
      }
      function renderGraph(id, subject) {
        var gc = document.getElementById("reg-graph"), cap = document.getElementById("reg-graph-cap");
        if (!gc || !window.POPPY_GRAPH) return;
        var sub = window.POPPY.neighborhood(id);
        if (!sub) { gc.innerHTML = ""; if (cap) cap.innerHTML = "No connections to graph yet."; return; }
        var total = sub.nodes.length - 1;
        var omitted = trimSub(sub, 28);
        window.POPPY_GRAPH.renderSubgraph(gc, sub, { onNodeClick: onGraphNode });
        if (cap) cap.innerHTML = 'Centered on <em>' + esc(subject.label) + '</em> · '
          + (omitted ? 'showing a sample of ' + (total - omitted) + ' of ' + total + ' neighbours'
                     : sub.edges.length + ' relationship' + (sub.edges.length === 1 ? '' : 's'))
          + ' — click any circle to refocus.';
      }

      // ── specimen plate imagery (Explore page only, hot-linked, nothing stored) ──
      // Plants  → lead photograph via the MediaWiki pageimages API (Wikimedia Commons)
      // Compounds → 2D skeletal structure via the PubChem PUG REST image endpoint
      var IMG_CACHE_KEY = "poppy-explore-media";
      function imgCache() { try { return JSON.parse(localStorage.getItem(IMG_CACHE_KEY) || "{}"); } catch (e) { return {}; } }
      function saveImgCache(c) { try { localStorage.setItem(IMG_CACHE_KEY, JSON.stringify(c)); } catch (e) {} }

      function setPlate(fig, src) {
        if (!fig) return;
        var img = fig.querySelector("img");
        img.onload = function () { fig.classList.remove("is-loading"); fig.classList.add("has-img"); };
        img.onerror = function () { fig.classList.remove("is-loading"); }; // leaves the fallback note
        img.src = src;
      }

      function resolveMedia(subject) {
        var fig = document.getElementById("subject-media");
        if (!fig) return;

        // Compounds: PubChem renders a structure by chemical name directly — no
        // lookup round-trip needed, just point the <img> at the PUG REST endpoint.
        if (subject.role === "Compound") {
          var ik = propVal(subject, "InChIKey");
          setPlate(fig, ik
            ? "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/inchikey/" + encodeURIComponent(ik) + "/PNG"
            : "https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/" + encodeURIComponent(subject.label) + "/PNG");
          return;
        }

        // Plants: resolve the Wikipedia lead image (cached per entity).
        var cache = imgCache();
        var key = subject.id || subject.label;
        if (cache[key] === "none") { fig.classList.remove("is-loading"); return; }
        if (cache[key]) { setPlate(fig, cache[key]); return; }

        var title = subject.wiki || subject.label;
        var url = "https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*"
                + "&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=600&titles="
                + encodeURIComponent(title);
        fetch(url, { headers: { accept: "application/json" } })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            var src = null;
            try { var pages = j.query.pages; var p = pages[Object.keys(pages)[0]]; src = p && p.thumbnail && p.thumbnail.source; } catch (e) {}
            if (src) { cache[key] = src; saveImgCache(cache); setPlate(fig, src); }
            else { cache[key] = "none"; saveImgCache(cache); fig.classList.remove("is-loading"); }
          })
          .catch(function () { fig.classList.remove("is-loading"); });
      }

      function renderEmpty() {
        root.innerHTML = '<section class="register"><div class="reg-empty">'
          + 'Look up an entity above to see its register of connections.</div></section>';
      }

      document.getElementById("reg-search-btn").addEventListener("click", function () { lookup(); });
      input.addEventListener("keydown", function (e) { if (e.key === "Enter") lookup(); });
      document.querySelectorAll(".reg-chips .chip").forEach(function (c) {
        c.addEventListener("click", function () { lookup(c.dataset.q); });
      });

      // keep the graph filling its container as the viewport changes
      var _grT;
      window.addEventListener("resize", function () {
        clearTimeout(_grT);
        _grT = setTimeout(function () {
          if (currentId && NODES[currentId]) renderGraph(currentId, NODES[currentId]);
        }, 200);
      });

      // initial: ?q= (an id or a name, from Home / links) else a sensible default
      var q = null;
      try { q = new URLSearchParams(window.location.search).get("q"); } catch (e) {}
      lookup(q || "Papaver somniferum");
    })();
  
