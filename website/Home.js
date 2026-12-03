  (function () {
    "use strict";
    // 24 illustrated species (the Köhler plates). `bin` is the antique binomial shown on the
    // plate; `q` is the accepted name used to open it in Explore; `wiki` is the Wikipedia title
    // used only to resolve a live photo; `conn` is its connection count in the exported graph.
    var SPECIES = [
      { slug:"papaver-somniferum", q:"Papaver somniferum",    bin:"Papaver somniferum",    common:"Opium poppy",      wiki:"Papaver somniferum",   conn:387 },
      { slug:"digitalis-purpurea", q:"Digitalis purpurea",    bin:"Digitalis purpurea",    common:"Foxglove",         wiki:"Digitalis purpurea",   conn:209 },
      { slug:"camellia-thea", q:"Camellia sinensis",         bin:"Camellia thea",         common:"Tea",              wiki:"Camellia sinensis",    conn:895 },
      { slug:"nicotiana-tabacum", q:"Nicotiana tabacum",     bin:"Nicotiana tabacum",     common:"Tobacco",          wiki:"Nicotiana tabacum",    conn:864 },
      { slug:"cinnamomum-zeylanicum", q:"Cinnamomum verum", bin:"Cinnamomum zeylanicum", common:"Ceylon cinnamon",  wiki:"Cinnamomum verum",     conn:65 },
      { slug:"datura-stramonium", q:"Datura stramonium",     bin:"Datura stramonium",     common:"Jimsonweed",       wiki:"Datura stramonium",    conn:217 },
      { slug:"croton-tiglium", q:"Croton tiglium",        bin:"Croton tiglium",        common:"Purging croton",   wiki:"Croton tiglium",       conn:168 },
      { slug:"rosa-centifolia", q:"Rosa centifolia",       bin:"Rosa centifolia",       common:"Cabbage rose",     wiki:"Rosa × centifolia",    conn:31 },
      { slug:"citrus-limonum", q:"Citrus limon",        bin:"Citrus limonum",        common:"Lemon",            wiki:"Lemon",                conn:293 },
      { slug:"ipomoea-purga", q:"Ipomoea purga",         bin:"Ipomoea purga",         common:"Jalap",            wiki:"Ipomoea purga",        conn:25 },
      { slug:"verbascum-phlomoides", q:"Verbascum phlomoides",  bin:"Verbascum phlomoides",  common:"Orange mullein",   wiki:"Verbascum phlomoides", conn:51 },
      { slug:"inula-helenium", q:"Inula helenium",        bin:"Inula helenium",        common:"Elecampane",       wiki:"Inula helenium",       conn:269 },
      { slug:"tussilago-farfara", q:"Tussilago farfara",     bin:"Tussilago farfara",     common:"Coltsfoot",        wiki:"Tussilago farfara",    conn:213 },
      { slug:"levisticum-officinale", q:"Levisticum officinale", bin:"Levisticum officinale", common:"Lovage",           wiki:"Levisticum officinale",conn:116 },
      { slug:"anacyclus-pyrethrum", q:"Anacyclus pyrethrum",   bin:"Anacyclus pyrethrum",   common:"Pellitory",        wiki:"Anacyclus pyrethrum",  conn:107 },
      { slug:"erythraea-centaurium", q:"Centaurium erythraea",  bin:"Erythraea centaurium",  common:"Common centaury",  wiki:"Centaurium erythraea", conn:71 },
      { slug:"citrus-vulgaris", q:"Citrus aurantium",       bin:"Citrus vulgaris",       common:"Bitter orange",    wiki:"Bitter orange",        conn:413 },
      { slug:"rubus-idaeus", q:"Rubus idaeus",          bin:"Rubus idaeus",          common:"Raspberry",        wiki:"Rubus idaeus",         conn:234 },
      { slug:"prunus-cerasus", q:"Prunus cerasus",        bin:"Prunus cerasus",        common:"Sour cherry",      wiki:"Prunus cerasus",       conn:158 },
      { slug:"pirus-malus", q:"Malus domestica",           bin:"Pirus malus",           common:"Apple",            wiki:"Malus domestica",      conn:239 },
      { slug:"cydonia-vulgaris", q:"Cydonia oblonga",      bin:"Cydonia vulgaris",      common:"Quince",           wiki:"Cydonia oblonga",      conn:172 },
      { slug:"quercus-sessiliflora", q:"Quercus petraea Liebl.",  bin:"Quercus sessiliflora",  common:"Sessile oak",      wiki:"Quercus petraea",      conn:28 },
      { slug:"cnicus-benedictus", q:"Centaurea benedicta",     bin:"Cnicus benedictus",     common:"Blessed thistle",  wiki:"Centaurea benedicta",  conn:99 },
      { slug:"chrysanthemum-roseum", q:"Tanacetum coccineum",  bin:"Chrysanthemum roseum",  common:"Painted daisy",    wiki:"Tanacetum coccineum",  conn:63 }
    ];

    var SHOW = 8;                 // cards rendered per visit
    var ROMAN = ["I","II","III","IV","V","VI","VII","VIII","IX","X","XI","XII"];
    var CACHE_KEY = "poppy-featured-img-v2";  // { slug: url | "none" }
    var grid = document.getElementById("tabulae-grid");
    if (!grid) return;

    function readCache() {
      try { return JSON.parse(localStorage.getItem(CACHE_KEY) || "{}"); } catch (e) { return {}; }
    }
    function writeCache(c) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch (e) {} }

    function shuffle(a) {
      a = a.slice();
      for (var i = a.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var t = a[i]; a[i] = a[j]; a[j] = t;
      }
      return a;
    }

    // (thumbnail size is requested directly from the MediaWiki API below)

    var cache = readCache();

    function resolveImage(sp, imgEl, box) {
      // cached hit
      if (cache[sp.slug] && cache[sp.slug] !== "none") { applyImg(imgEl, box, cache[sp.slug]); return; }
      if (cache[sp.slug] === "none") { box.classList.remove("is-loading"); return; }

      // Ask the MediaWiki API for the page's lead image at 500px. The API
      // generates a guaranteed-valid (cached) thumbnail URL and follows the
      // redirect from antique synonyms to the modern accepted name.
      var url = "https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*"
              + "&redirects=1&prop=pageimages&piprop=thumbnail&pithumbsize=500&titles="
              + encodeURIComponent(sp.wiki);
      fetch(url, { headers: { accept: "application/json" } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          var src = null;
          try {
            var pages = j.query.pages;
            var p = pages[Object.keys(pages)[0]];
            src = p && p.thumbnail && p.thumbnail.source;
          } catch (e) {}
          if (src) { cache[sp.slug] = src; writeCache(cache); applyImg(imgEl, box, src); }
          else { cache[sp.slug] = "none"; writeCache(cache); box.classList.remove("is-loading"); }
        })
        .catch(function () { box.classList.remove("is-loading"); });
    }

    function applyImg(imgEl, box, src) {
      imgEl.onload = function () {
        box.classList.remove("is-loading");
        box.classList.add("has-img");
        // Set the reveal inline and synchronously (no rAF — it pauses on
        // backgrounded tabs). The element was painted at the base opacity:0,
        // so an active tab still fades in via the CSS transition.
        imgEl.style.opacity = "1";
        imgEl.style.transform = "scale(1)";
        var pb = box.querySelector(".pb");
        if (pb) pb.style.opacity = "0";
      };
      imgEl.onerror = function () { box.classList.remove("is-loading"); };
      imgEl.src = src;
    }

    function render() {
      var pick = shuffle(SPECIES).slice(0, SHOW);
      grid.innerHTML = "";
      pick.forEach(function (sp, i) {
        var plate = document.createElement("a");
        plate.className = "tab-plate";
        plate.href = "Explore.html?q=" + encodeURIComponent(sp.q || sp.bin);
        plate.setAttribute("aria-label", "Explore " + sp.bin + " (" + sp.common + ")");

        var box = document.createElement("div");
        box.className = "plate-box is-loading";

        var pc = document.createElement("div");
        pc.className = "pc";
        pc.textContent = "Tab. " + (ROMAN[i] || (i + 1));

        var pb = document.createElement("div");
        pb.className = "pb";
        pb.textContent = sp.bin;

        var img = document.createElement("img");
        img.className = "plate-img";
        img.alt = sp.bin + " — " + sp.common;
        img.referrerPolicy = "no-referrer";

        box.appendChild(pc);
        box.appendChild(pb);
        box.appendChild(img);

        var cap = document.createElement("div");
        cap.className = "tab-caption";
        var lat = document.createElement("div");
        lat.className = "lat";
        lat.textContent = sp.bin;
        var tc = document.createElement("div");
        tc.className = "mono-cap tc";
        tc.textContent = sp.common + (sp.conn ? " · " + sp.conn.toLocaleString("en-US") + " connections" : "");
        cap.appendChild(lat);
        cap.appendChild(tc);

        plate.appendChild(box);
        plate.appendChild(cap);
        grid.appendChild(plate);

        resolveImage(sp, img, box);
      });
    }

    render();
  })();
  

    // ─── Landing graph teaser + search (full knowledge graph via poppy-kg.js) ───
    const KG = window.POPPY_KG;
    const { ROLE_COLOR } = window.POPPY;
    const MAX_NEIGHBOURS = 24;    // keep the teaser readable for high-degree entities

    let lastSub = null;

    // Home's graph is a landing teaser; clicking a node opens it in Explore's knowledge graph.
    function onGraphNodeClick(id) { window.location.href = "Explore.html?q=" + encodeURIComponent(id); }

    function trimSub(sub, max) {
      const c = sub.center, conn = window.POPPY.connectionCount;
      const neigh = sub.nodes.filter((n) => n.id !== c);
      if (neigh.length <= max) return 0;
      // a varied sample: best-connected of each concept first, round-robin across concepts
      const byRole = {};
      neigh.sort((a, b) => conn(b.id) - conn(a.id)).forEach((n) => (byRole[n.role] = byRole[n.role] || []).push(n));
      const keep = { [c]: true }, roles = Object.keys(byRole);
      for (let i = 0, k = 0; k < max && i < neigh.length; i++) {
        roles.forEach((r) => { if (k < max && byRole[r][i]) { keep[byRole[r][i].id] = true; k++; } });
      }
      sub.nodes = sub.nodes.filter((n) => keep[n.id]);
      sub.edges = sub.edges.filter((e) => keep[e.source] && keep[e.target]);
      return neigh.length - max;
    }

    function renderSubgraph(sub, opts) {
      lastSub = sub;
      window.POPPY_GRAPH.renderSubgraph(document.getElementById("graph"), sub, { onNodeClick: onGraphNodeClick });
      const role = (window.POPPY.ROLE_LABEL[sub.role] || sub.role || "");
      const ex = opts && opts.example;
      const total = window.POPPY.connectionCount(sub.center);
      document.getElementById("graph-caption").innerHTML =
        (ex ? `<span style="color:var(--umber); font-family:var(--mono); font-size:11px; letter-spacing:0.16em; text-transform:uppercase; margin-right:10px;">An example ❦</span>` : "") +
        `Centered on <em>${esc(sub.label)}</em>` +
        ` <span style="color:var(--umber); font-style:normal; font-family:var(--mono); font-size:11px; letter-spacing:0.18em; text-transform:uppercase; margin-left:8px;">${esc(role)}</span>`;
      document.getElementById("msg").textContent =
        `${total.toLocaleString()} direct connections` +
        (sub.nodes.length - 1 < total ? ` — a sample of ${sub.nodes.length - 1} shown.` : ".") +
        " Click any circle, or Explore further, for the full register.";
    }

    // load an entity from the full graph and draw its (sampled) neighbourhood
    function focusOn(id, opts) {
      opts = opts || {};
      return Promise.all([KG.get(id), KG.meta()]).then(([rec, meta]) => {
        if (!rec) return;
        KG.inject(id, rec, meta);
        const sub = window.POPPY.neighborhood(id);
        if (!sub) return;
        trimSub(sub, MAX_NEIGHBOURS);
        if (!opts.example) document.getElementById("search").value = sub.label;
        const ef = document.getElementById("explore-further");
        if (ef) ef.href = "Explore.html?q=" + encodeURIComponent(id);
        document.body.classList.add("graph-active");
        const wrap = document.getElementById("graph-wrap");
        wrap.hidden = false;   // unhide BEFORE rendering so clientWidth/clientHeight read correctly
        requestAnimationFrame(() => renderSubgraph(sub, opts));
      }).catch(() => {});      // the teaser is decorative — fail quietly
    }

    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

    function runSearch(q) {
      const query = (q || document.getElementById("search").value || "").trim();
      if (!query) { document.getElementById("msg").textContent = "Type a plant name, compound, target, or trial."; return; }
      window.location.href = "Explore.html?q=" + encodeURIComponent(query);   // explore lives on Explore
    }

    // ─── Search + autosuggest over every entity in the graph ───────────
    (function () {
      const input = document.getElementById("search");
      const box = document.getElementById("suggest");
      const btn = document.getElementById("searchBtn");
      if (!input || !box) return;

      let items = [], active = -1, seq = 0;

      function render(val) {
        const q = (val || "").trim();
        if (q.length < 2) return close();
        const my = ++seq;
        KG.search(q, 10).then((r) => {
          if (my !== seq || document.activeElement !== input) return;   // stale response
          items = r.list; active = -1;
          if (!items.length) return close();
          const rows = items.map((it, i) => {
            const color = (ROLE_COLOR && ROLE_COLOR[it.role]) || "var(--umber)";
            const alt = it.viaAlt && it.alt ? `<span class="s-common">${esc(it.alt)}</span>` : "";
            const meta = it.deg ? `<span class="s-meta">${it.deg.toLocaleString()} link${it.deg === 1 ? "" : "s"}</span>` : "";
            const type = window.POPPY.ROLE_LABEL[it.role] || it.role;
            return `<li role="option" data-i="${i}"><span class="s-dot" style="background:${color}"></span>`
                 + `<span class="s-name">${esc(it.name)}${alt}</span>${meta}<span class="s-type">${esc(type)}</span></li>`;
          });
          const more = r.total - items.length;
          if (more > 0) rows.push(`<li class="s-more" aria-disabled="true">+${more.toLocaleString()} more — keep typing to narrow</li>`);
          box.innerHTML = rows.join("");
          box.hidden = false; input.setAttribute("aria-expanded", "true");
        }).catch(() => close());
      }
      function close() { box.hidden = true; box.innerHTML = ""; items = []; active = -1; input.setAttribute("aria-expanded", "false"); }
      function setActive(i) {
        const lis = box.querySelectorAll("li");
        if (lis[active]) lis[active].classList.remove("active");
        active = items.length ? (i + items.length) % items.length : -1;
        if (lis[active]) { lis[active].classList.add("active"); lis[active].scrollIntoView({ block: "nearest" }); }
      }
      function choose(it) {
        if (!it) return;
        input.value = it.name; close();
        window.location.href = "Explore.html?q=" + encodeURIComponent(it.id);
      }

      input.addEventListener("focus", () => { KG.meta(); });   // warm the meta fetch
      let t;
      input.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => render(input.value), 70); });
      input.addEventListener("keydown", (e) => {
        if (box.hidden) { if (e.key === "Enter") runSearch(); return; }
        if (e.key === "ArrowDown") { e.preventDefault(); setActive(active + 1); }
        else if (e.key === "ArrowUp") { e.preventDefault(); setActive(active - 1); }
        else if (e.key === "Enter") { e.preventDefault(); active >= 0 ? choose(items[active]) : runSearch(); }
        else if (e.key === "Escape") { close(); }
      });
      box.addEventListener("mousedown", (e) => {   // mousedown beats input blur
        const li = e.target.closest("li"); if (!li || !li.dataset.i) return;
        e.preventDefault(); choose(items[+li.dataset.i]);
      });
      input.addEventListener("blur", () => setTimeout(close, 120));

      btn.addEventListener("click", () => runSearch());
      document.querySelectorAll(".try-chips .chip").forEach((c) => {
        if (c.id === "surprise") return;
        c.addEventListener("click", () => { input.value = c.dataset.q; runSearch(c.dataset.q); });
      });
      // "Surprise me" → one of the best-connected plants in the graph
      const surpriseBtn = document.getElementById("surprise");
      if (surpriseBtn) surpriseBtn.addEventListener("click", () => {
        KG.meta().then((m) => {
          const pool = (m.featured && m.featured.plants) || [];
          if (!pool.length) return;
          close();
          window.location.href = "Explore.html?q=" + encodeURIComponent(pool[Math.floor(Math.random() * pool.length)]);
        });
      });
    })();

    // Landing: Home.html?q=<id|name> centres the teaser on that entity, else a live example.
    (function () {
      let q = null;
      try { q = new URLSearchParams(window.location.search).get("q"); } catch (e) {}
      KG.resolve(q || "Papaver somniferum").then((id) => { if (id) focusOn(id, { example: !q }); });
    })();

    // headline numbers come from the exported graph's meta.json (static values are a fallback)
    KG.meta().then((m) => {
      document.querySelectorAll("[data-count]").forEach((el) => {
        const v = m.counts && m.counts[el.getAttribute("data-count")];
        if (typeof v === "number") el.textContent = v.toLocaleString("en-US");
      });
    }).catch(() => {});

    // "What can you ask POPPy?" cards → open the worked example in Explore
    document.querySelectorAll(".ask-card[data-example]").forEach((card) => {
      const go = () => {
        const exId = card.getAttribute("data-example");
        if (!exId) return;
        window.location.href = "Explore.html?q=" + encodeURIComponent(exId);
      };
      card.addEventListener("click", go);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); }
      });
    });

    // Re-render when the viewport changes so the graph keeps filling the container
    let resizeT;
    window.addEventListener("resize", () => {
      clearTimeout(resizeT);
      resizeT = setTimeout(() => { if (lastSub) renderSubgraph(lastSub); }, 150);
    });


    // ─── Botanical plate rotator ───
    (function () {
      const INTERVAL_MS = 5000;
      const rotator = document.getElementById("rotator");
      if (!rotator) return;
      const images = Array.from(rotator.querySelectorAll(".plate-slide"));
      const caption = rotator.querySelector(".caption");
      const dotsEl = rotator.querySelector(".dots");
      let current = 0;
      let timer;

      images.forEach((_, i) => {
        const dot = document.createElement("button");
        dot.className = "dot" + (i === 0 ? " active" : "");
        dot.setAttribute("aria-label", "Go to plate " + (i + 1));
        dot.addEventListener("click", () => { goTo(i); resetTimer(); });
        dotsEl.appendChild(dot);
      });

      function goTo(index) {
        images[current].classList.remove("active");
        dotsEl.children[current].classList.remove("active");
        current = (index + images.length) % images.length;
        images[current].classList.add("active");
        dotsEl.children[current].classList.add("active");
        const bin = images[current].dataset.bin || "";
        const common = images[current].dataset.common || "";
        caption.innerHTML = bin + (common ? `<span class="common">${common}</span>` : "");
        rotator.classList.toggle("show-caption", !!bin);
      }

      function advance() { goTo(current + 1); }
      function resetTimer() { clearInterval(timer); timer = setInterval(advance, INTERVAL_MS); }

      rotator.addEventListener("mouseenter", () => clearInterval(timer));
      rotator.addEventListener("mouseleave", resetTimer);

      goTo(0);
      resetTimer();
    })();
  
