# Rebuild 2026-12 — findings for review against v2.5

This branch (`archive/rebuild-2026-12`) holds a parallel rebuild made in Nov–Dec 2026 with
`scripts/rebuild_ontology.py`. It was made without knowing about the v2.2–v2.5 work on `main`.
**v2.5 is canonical.** This branch is kept only as a cross-check. Below are the things it found,
for review against v2.5.

## Bugs found in the original pipeline (check whether any survive in v2.5)

1. **Trial fan-out.** The old stage 4 (`clinical_trials`) linked every *ingredient* trial of a plant to
   *every* compound of that plant. For example, NCT03834766 (an amphetamine ADHD trial) was linked to
   41 *Tetradium ruticarpum* compounds.
   - Fix here: a trial links to a compound only when a ClinicalTrials.gov intervention (name or
     otherNames, API v2) names it. Matching is exact, or whole-word for names of 5+ characters,
     with a stoplist of non-actives. Plant trials link only to the plant.
   - v2.5's recipe describes the same rule ("compound is the intervention"), so this is probably
     already handled. Worth spot-checking NCT03834766.
2. **CMAUP "PMID" column.** Many Reference_IDs labelled PMID resolve to unrelated papers; one
   resolved to a 1979 psychiatry policy article. v2.5 keeps IDs below 5,000,000 as
   `hasReferenceText` only, which looks right.
3. **CMAUP dangling links.** The old `cmaup` stage kept one plant per compound and linked to
   `Plant_*` IRIs that were never minted.
4. **Plant name variants.** "Papaver somniferum L." and "Papaver somniferum" were separate nodes.
   - Rule here: key = genus + epithet, plus the rank marker (var./subsp./f.) and the name after it,
     authorities dropped. "sp./spp." is never merged.
   - v2.5's `dedup_plants_v25.py` is stricter (it never merges infraspecific names), which is fine.
5. **Hand-written mock data on the website.** `website/ontology-data.js` contained a hard-coded
   graph, including a "Kumar et al., 2018" citation whose DOI does not match such a paper.
   Removed in the website migration.

## Counts (this rebuild vs v2.5)

| | this branch | v2.5 |
|---|---|---|
| plants with compounds | 39,645 | 39,941 |
| plant-linked compounds | 189,023 | 205,769 |
| plant–compound links | 1,010,552 | 1,013,231 |
| clinical trials | 13,155 (595 plant-direct) | 15,155 |
| papers (COCONUT DOIs) | 73,675 | 73,549 DOIs (+714 Dr. Duke refs) |
| targets | 1,973 (CMAUP + DrugCentral/ChEMBL) | 62,407 genes · 1,334 ProteinTargets (module) |

## Reusable bits

- ClinicalTrials.gov API v2 fetch with a cache (`_ctgov_fill` in `rebuild_ontology.py`). It adds the
  trial title, conditions, phases, status and intervention names.
- The website exporter (`scripts/export_website_data.py`) and client (`website/poppy-kg.js`). These were
  carried onto `main` and adapted to read v2.5.
