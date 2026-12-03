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
      var META = null;             // data/kg/meta.json (sources, qualifiers, counts)
      KG.meta().then(function (m) { META = m; });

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
      // A query that names several entities exactly (a shared common name, two records with one
      // name) opens a pick-list; otherwise the best match opens directly.
      function lookup(q) {
        var query = (q || input.value || "").trim();
        if (!query) { msg.textContent = "Type a name to look up."; return; }
        msg.textContent = "Searching…";
        var asId = /^[A-Za-z0-9_.:\-]+$/.test(query);   // ids have no spaces (e.g. Organism_3285, ptgs2, path:hsa04010)
        (asId ? KG.get(query).catch(function () { return null; }) : Promise.resolve(null)).then(function (rec) {
          if (rec) { loadEntity(query); return; }
          return KG.search(query, 200).then(function (r) {
            var nq = KG.norm(query);
            var exact = r.list.filter(function (h) {
              return KG.norm(h.name) === nq || splitNames(h.alt).some(function (a) { return KG.norm(a) === nq; });
            });
            // a citation that happens to carry the same name shouldn't shadow the entity itself
            var main = exact.filter(function (h) { return h.role !== "Citation"; });
            if (main.length) exact = main;
            if (exact.length > 1) { msg.textContent = ""; renderDisambig(exact, query); return; }
            var hit = exact[0] || r.list[0];
            if (hit) loadEntity(hit.id);
            else msg.textContent = 'No entry for "' + query + '".';
          });
        }).catch(function () { msg.textContent = "Search is unavailable right now — please try again."; });
      }
      function renderDisambig(matches, query) {
        var cap = 60, shown = matches.slice(0, cap);
        var h = '<section class="register"><div class="reg-disambig">'
              + '<div class="reg-disambig-head"><b>' + matches.length + '</b> entries match “' + esc(query) + '”'
              + (matches.length > cap ? ' (showing the first ' + cap + ')' : '') + '</div><ul class="reg-hits">';
        shown.forEach(function (m) {
          var via = m.viaAlt ? '<span class="hit-via">matched “' + esc(m.alt) + '”</span>' : '';
          var name = m.role === "Plant" ? '<span class="hit-latin">' + esc(m.name) + '</span>'
                                        : '<span class="hit-latin hit-roman">' + esc(m.name) + '</span>';
          h += '<li class="reg-hit" data-id="' + esc(m.id) + '" tabindex="0">' + name
             + '<span class="hit-common">' + esc(ROLE_LABEL[m.role] || m.role) + ' · ' + m.deg.toLocaleString() + ' connections</span>'
             + via + '</li>';
        });
        h += '</ul></div></section>';
        root.innerHTML = h;
        currentId = null;
        root.querySelectorAll(".reg-hit").forEach(function (li) {
          li.addEventListener("click", function () { loadEntity(li.dataset.id); });
          li.addEventListener("keydown", function (e) {
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); loadEntity(li.dataset.id); }
          });
        });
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
        var tog = e.target.closest(".ev-toggle");
        if (tog) {
          tog.closest(".ev-block").querySelectorAll(".ev-hidden").forEach(function (li) { li.classList.remove("ev-hidden"); });
          tog.remove(); return;
        }
        var more = e.target.closest("[data-expand]");
        if (more && currentId) { expanded[more.getAttribute("data-expand")] = true; render(currentId, { keepScroll: true }); return; }
        var link = e.target.closest("a.name-link[data-id]");
        if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
          e.preventDefault(); loadEntity(link.getAttribute("data-id"));
        }
      });

      function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

      // "a; b [lang]; c" -> ["a", "b", "c"] (language tags dropped)
      function splitNames(s) {
        if (!s) return [];
        return String(s).split(";").map(function (x) { return x.replace(/\s*\[[a-z?-]+\]\s*$/i, "").trim(); }).filter(Boolean);
      }
      // "Also known as" / "Scientific synonyms" under the subject's name
      function otherNamesHtml(n) {
        var html = "";
        var commons = splitNames(n.common);
        if (commons.length) {
          html += '<div class="common"><span class="lbl">' + (n.role === "Plant" ? "Also known as:" : "Name:") + '</span> '
                + commons.map(esc).join(" &middot; ") + '</div>';
        }
        var syns = splitNames(n.syn);
        if (syns.length) {
          html += '<div class="common syn"><span class="lbl">Scientific synonyms:</span> <em>'
                + syns.map(esc).join('</em> &middot; <em>') + '</em></div>';
        }
        return html;
      }

      // name cell: italic Latin binomial for plants, roman for everything else,
      // with the first vernacular name appended in umber when present.
      function nameCell(n) {
        var latin = n.role === "Plant"
          ? '<span class="latin">' + esc(n.label) + '</span>'
          : esc(n.label);
        var first = splitNames(n.common)[0];
        var vern = first ? '<span class="vern">' + esc(first) + '</span>' : "";
        return latin + vern;
      }

      // source chips for a link (bitmask -> meta.sources), plus qualifier notes as a tooltip
      function srcChips(src, q) {
        if (!META || !src) return "";
        var out = "";
        META.sources.forEach(function (s) {
          if (src & s.bit) out += '<span class="src-chip' + (s.bit === 2 ? ' src-cmaup' : '') + '" title="' + esc(s.name + " — " + s.licence) + '">' + esc(s.name) + '</span>';
        });
        if (q) {
          var notes = Object.keys(META.qualifiers).filter(function (b) { return q & +b; }).map(function (b) { return META.qualifiers[b]; });
          if (notes.length) out += '<span class="src-chip src-q" title="' + esc(notes.join("; ")) + '">' + (q & 1 ? "weak" : "via") + '</span>';
        }
        return '<span class="src-chips">' + out + '</span>';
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
        var gene = propVal(n, "Gene symbol");
        var ncbi = propVal(n, "NCBI Gene");
        var uniprot = propVal(n, "UniProt");
        if (!gene) return "";
        var tags = [];
        tags.push('<a class="gtag gtag-gene" href="' + esc(ncbi || ("https://www.ncbi.nlm.nih.gov/gene/?term=" + encodeURIComponent(gene) + "%5Bsym%5D+AND+human%5Borgn%5D"))
          + '" target="_blank" rel="noopener" title="NCBI Gene">'
          + '<span class="gk">gene</span>' + esc(gene) + '<span class="ext">\u2197</span></a>');
        if (uniprot) {
          tags.push('<a class="gtag" href="' + esc(uniprot) + '" target="_blank" rel="noopener" title="UniProt"><span class="gk">uniprot</span>'
            + esc(uniprot.split("/").filter(Boolean).pop()) + '<span class="ext">\u2197</span></a>');
        }
        return '<div class="gtags">' + tags.join("") + '</div>';
      }

      // ── Evidence panel: clinical trials, bioactivity measurements and literature, built from
      //    the entity's Research neighbours and its bioactivity rows ──
      var EV_FOLD = 10;   // items shown per block before "Show all"
      function evBlock(title, count, body, note) {
        return '<div class="ev-block"><div class="ev-head"><span class="concept">' + esc(title) + '</span>'
             + '<span class="tally">' + count.toLocaleString() + '</span>' + (note ? '<span class="ev-note">' + note + '</span>' : '')
             + '</div>' + body + '</div>';
      }
      function evList(items) {
        var html = '<ul class="ev-list">' + items.map(function (li, i) {
          return i < EV_FOLD ? li : li.replace("<li>", '<li class="ev-hidden">');
        }).join("") + '</ul>';
        if (items.length > EV_FOLD) html += '<button type="button" class="ev-toggle">Show all ' + items.length.toLocaleString() + '</button>';
        return html;
      }
      function phaseRank(p) { var m = String(p || "").match(/(\d)(?!.*\d)/); return m ? +m[1] : 0; }
      function evidenceHtml(subject, rels) {
        var trials = [], lit = [], html = "";
        rels.forEach(function (rel) {
          var n = NODES[rel.id];
          if (!n || n.role !== "Citation") return;
          if (/^ClinicalTrial_/.test(rel.id)) trials.push({ rel: rel, n: n }); else lit.push({ rel: rel, n: n });
        });
        trials.sort(function (a, b) { return phaseRank(b.n.note) - phaseRank(a.n.note) || a.n.label.localeCompare(b.n.label); });
        if (trials.length) {
          html += evBlock("Clinical trials", trials.length, evList(trials.map(function (t) {
            var nct = t.rel.id.replace(/^ClinicalTrial_CT_/, "");
            return '<li><a class="name-link" data-id="' + esc(t.rel.id) + '" href="Explore.html?q=' + encodeURIComponent(t.rel.id) + '">'
                 + esc(t.n.label) + '</a> <a href="https://clinicaltrials.gov/study/' + encodeURIComponent(nct) + '" target="_blank" rel="noopener">'
                 + esc(nct) + '<span class="ext">↗</span></a>' + (t.n.note ? ' <span class="ev-tag">' + esc(t.n.note) + '</span>' : '')
                 + srcChips(t.rel.src, 0) + '</li>';
          })), subject.role === "Compound" ? "trials testing this compound as an intervention" : (subject.role === "Plant" ? "trials of the plant itself" : ""));
        }
        var bio = subject.bio || [];
        if (bio.length) {
          html += evBlock("Bioactivity measurements", bio.length, evList(bio.map(function (b) {
            var v = [b[2], b[3], b[4], b[5]].filter(Boolean).join(" ");
            var ref = b[6] || "", pm = ref.match(/^PMID:(\d+)$/);
            return '<li><a class="name-link ev-gene" data-id="' + esc(b[0]) + '" href="Explore.html?q=' + encodeURIComponent(b[0]) + '">' + esc(b[1]) + '</a> '
                 + '<span class="ev-text">' + esc(v) + '</span>'
                 + (pm ? ' <a href="https://pubmed.ncbi.nlm.nih.gov/' + pm[1] + '/" target="_blank" rel="noopener">PMID ' + pm[1] + '<span class="ext">↗</span></a>'
                       : (ref ? ' <span class="ev-ref">' + esc(ref) + '</span>' : ''))
                 + srcChips(2, 0) + '</li>';
          })));
        }
        if (lit.length) {
          lit.sort(function (a, b) { return a.n.label.localeCompare(b.n.label); });
          html += evBlock("Literature", lit.length, evList(lit.map(function (l) {
            var link = l.n.doi ? ' <a href="https://doi.org/' + encodeURI(l.n.doi) + '" target="_blank" rel="noopener">doi:' + esc(l.n.doi) + '<span class="ext">↗</span></a>' : "";
            return '<li><a class="name-link" data-id="' + esc(l.rel.id) + '" href="Explore.html?q=' + encodeURIComponent(l.rel.id) + '">'
                 + esc(l.n.doi ? "Publication" : l.n.label) + '</a>' + link + srcChips(l.rel.src, 0) + '</li>';
          })));
        }
        return html ? '<div class="ev-title">Evidence</div>' + html : "";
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
              + '<span class="mono-cap" style="opacity:0.85">' + esc(ROLE_LABEL[subject.role] || subject.role)
              + (subject.kind && subject.kind !== subject.role && subject.kind !== "Plant" && subject.kind !== "Compound" ? ' · ' + esc(subject.kind) : '')
              + '</span></span>';
        html += '<h1>' + esc(subject.label) + '</h1>';
        html += otherNamesHtml(subject);
        if (subject.lic) {
          html += '<div class="lic-note">From the DrugCentral / ChEMBL module · licensed ' + esc(subject.lic) + '</div>';
        }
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
            if (pair[0] === "Type" || (subject.role === "Target" && (pair[0] === "Gene symbol" || pair[0] === "UniProt"))) return;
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
            if (role === "Citation" && subject.role !== "Citation") return;   // listed in the evidence panel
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
              html += '<div class="pred"><span class="arrow">' + arrow + '</span> ' + esc(pred) + srcChips(rel.src, rel.q) + '</div>';
              html += '<div class="name"><a class="name-link" data-id="' + esc(rel.id) + '" href="Explore.html?q=' + encodeURIComponent(rel.id) + '">' + nameCell(n) + '</a>' + (doiLink(n) ? '<br>' + doiLink(n) : '') + '</div>';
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

        // ── evidence: clinical trials, bioactivity, literature ──
        var ev = evidenceHtml(subject, relations);
        if (ev) html += '<section class="evidence" id="evidence">' + ev + '</section>';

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
  
