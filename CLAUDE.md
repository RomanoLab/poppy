# CLAUDE.md — POPPy project guide

> Auto-loaded by Claude Code in any session, on any machine. Keep it current: it is
> the hand-off that survives `git push`/`pull`. The active work plan and session log are
> kept in local, gitignored working notes (not committed to the repo).

## What POPPy is

POPPy (**Phyto-Ontology Platform for Pharmacology**) is an ontology / knowledge graph of
medicinal-plant phytochemistry, plus a static website that disseminates and visualizes it.
Built and maintained by the **Romano Lab, University of Pennsylvania**.

It links five top-level concepts and the named relationships between them:

- **PlantConcept** — species, taxonomy, geography, ethnobotanical context
- **ChemicalConcept** — molecules (SMILES, canonical SMILES, InChIKey, IUPAC, formula, MW, MACCS fingerprint), subclassed (polyphenols, carotenoids, phytosterols, saponins, etc.) via SMILES heuristics + ChEBI alignment
- **HumanConcept** — pathways, proteins, genes (drug targets)
- **TherapeuticConcept** — mechanism-of-action, therapeutic effects, ATC, dosage, toxicity
- **ResearchConcept** — evidence layer: papers (DOI), clinical trials (NCT), citation graph

## Current goal

Get the resource (website + ontology/KG/DB) ready for **publication**. Two requirements
drive everything: (1) make it **scientifically impactful** and (2) make it **clearly
distinguishable** from existing phytotherapy resources — especially **COCONUT**
(COlleCtion of Open NatUral producTs).

## Repository map

| Path | What |
|---|---|
| `website/` | The live static site. **No build step, no framework.** Pages are **content-only HTML** (refactored 2026-06-24); styles/scripts live in their own files: shared `poppy.css` + per-page `<Page>.css` + per-page `<Page>.js` (`botanical-margins.js` is kept inlined as the known-good state). `Home.html` is the entry point. See `website/BUILD-NOTES.md`. |
| `website/data/kg/` | The **whole knowledge graph** as static sharded JSON (~450 MB raw, ~115 MB gzipped), written by `scripts/export_website_data.py`: `e/<djb2(id)&1023>.json` entity records with labelled neighbours, `s/<prefix>.json` search shards, `c/` compact compound attributes (Download), `big/` very high-degree entities, `meta.json` counts. Read by `website/poppy-kg.js` (`window.POPPY_KG`). |
| `website/ontology-data.js` | Shared graph helpers + colours (`window.POPPY`). `NODES`/`EDGES` start empty and hold the neighbourhood in view (filled by `POPPY_KG.inject`). No hard-coded data. |
| `scripts/rebuild_ontology.py` | **The build.** Resumable, checkpointed port of the notebook (`--list`, `--from`, `--only`, `--force`). Checkpoints in `build/` (gitignored). |
| `scripts/export_website_data.py` | Newest checkpoint → `website/data/kg/`. Run after any rebuild, then `cache_bust.py`. |
| `data/ontology/poppystructure.rdf` | Hand-curated TBox scaffold (classes/properties), edited in Protégé. |
| `data/SOURCES.md` | Every input dataset, version, access notes, and enrichment APIs. |
| `notebooks/Ontology_Work_clean.ipynb` | End-to-end build pipeline — authoritative record of how the ontology was produced. |
| `src/poppy/`, `scripts/`, `configs/` | Python package + CLI + YAML configs for the (modularized) build. |
| `deploy/` | AWS EC2 provisioning (`aws-setup.sh`) + cloud-init bootstrap (`user-data.sh`). |

## Data scale (`website/data/kg/meta.json` — the source of truth; pages read it at runtime)

Clean plant-only rebuild (2026-12-02, `build/17_chebi.rdf`): **39,645 plants · 189,023 compounds ·
1,973 protein targets · 13,155 clinical trials (595 test a plant directly) · 73,675 papers ·
1.46 M relationships.** Non-plant organisms are gated out at build time (offline NCBI taxdump), and
compounds known only from non-plants are excluded on export. **Scope decision:** plants only for v1;
medicinal fungi deferred to a kingdom-typed v2 module.

Build facts worth knowing: CMAUP is loaded by the `cmaup_full` stage (all plant–ingredient links,
targets with gene/UniProt, trials). Trials come from CMAUP + ClinicalTrials.gov and are linked to a
compound **only** when the trial's registered interventions name it. CMAUP's "PMID" reference column
is NOT used: many IDs resolve to unrelated papers. Papers are COCONUT's per-compound DOIs (from the SDF,
so the build is offline after stage 02). Plant name variants ("X y L.") are merged in `final_cleanup`.

## Hosting / deploy

- **Live:** `poppyontology.org` — nginx static host on an **AWS EC2** instance (Ubuntu),
  provisioned by `deploy/aws-setup.sh`, bootstrapped by `deploy/user-data.sh`.
- The instance clones the public repo to `/opt/poppy/repo` and serves `website/` from
  `/var/www/poppy`. Redeploy on the box with `sudo poppy-deploy` (git pull + rsync + nginx reload).
- **TLS:** Let's Encrypt via certbot's nginx plugin. One-time after DNS is pointed: `sudo poppy-tls`
  (obtains the cert, adds `listen 443` + an 80→443 redirect, installs the `certbot.timer`
  auto-renewal). The cert lives in `/etc/letsencrypt` and survives `poppy-deploy` (which doesn't
  rewrite the vhost). **Allocate an Elastic IP** and point DNS at it — a plain EC2 public IP
  changes on stop/start, which would break DNS *and* cert renewal.
- **EC2 is the only deployment.** GitHub Pages is NOT used (the Pages workflow was removed —
  it failed to run). Don't re-add a Pages workflow.
- Full enriched ontology (RDF/XML, ~2 GB) lives on **Box**: https://upenn.box.com/v/poppyontology
  (too large for git; linked from the Download page).

## Conventions / gotchas

- **No build step for the site.** Edit `.html` for content; styles are in `poppy.css` (shared) +
  per-page `<Page>.css`, page logic in per-page `<Page>.js`. `botanical-margins.js` is kept
  **inlined** into each page's `<script id="bm-inline">` block (edit the standalone file, then
  re-inline). It needs `body { isolation: isolate }` (set in its `init()`) so its `z-index:-1`
  specimens render above the body background — don't remove that. See `website/BUILD-NOTES.md`.
- **Cache-busting (no build step):** local `<link>`/`<script>` refs carry a content-hash
  `?v=<sha1>` so returning visitors don't get stale cached assets after a deploy. **After editing
  any `website/*.css` or `*.js`, run `python3 scripts/cache_bust.py`** (idempotent) and commit the
  rewritten HTML. The shared `graph.js` + `ontology-data.js` get one hash across all pages;
  external refs (Google Fonts) are left alone. HTML files themselves rely on nginx revalidation.
- External runtime APIs (degrade gracefully): Wikimedia Commons (plant photos), PubChem
  PUG-REST (structure images), NCBI Gene + UniProt (gene-chip links).
- The big RDF is **not** committed; regenerate `website/data/` from the notebook and commit
  the JSON when data changes.
- CI runs ruff + black on `src`/`scripts` (excludes `src/poppy/ontology/sources`, `scripts/ingest`).

## Persisting work across machines

The public repo is what syncs across machines. The plan + session log are kept in local,
gitignored working notes (not committed) — append a dated entry to the progress log and
update the roadmap there each session. Because they aren't committed, keep your own backup
to carry them between machines.
