#!/usr/bin/env python
"""Export the rebuilt POPPy ontology to the website's static, sharded JSON data layer.

    python scripts/export_website_data.py                       # newest checkpoint in build/
    python scripts/export_website_data.py --rdf build/17_chebi.rdf

Reads one RDF/XML checkpoint written by scripts/rebuild_ontology.py and replaces
website/data/kg/ (see website/poppy-kg.js for the reader):

    meta.json        counts per concept, predicate table, search-shard splits, featured ids
    s/<key>.json     search shards — key = first 2 (or 3, for crowded prefixes) chars of each
                     normalized name token; entry = [id, label, roleCode, degree, alt]
    e/<b>.json       entity shards — b = djb2(id) & (ENTITY_SHARDS-1);
                     record = {l, r, n, c?, p?, doi?, nct?, x}
                     x = neighbours [predIdx, id, label, roleCode, degree, out(1)/in(0)]
    big/<id>.json    full record of a very high-degree entity (its shard copy has big:1)
    c/<b>.json       compact compound attributes for the Download slice builder —
                     b = djb2(id) & 255; {id: {n, f, mw, ik}}

Scope = the published resource: plants (Viridiplantae, as gated by the rebuild), every compound
linked to at least one of them, and every target / effect / trial / paper linked to those
plants or compounds. Anything else in the checkpoint (non-plant organisms, orphan compounds,
schema) is left out and counted in meta.json["excluded"].
"""

from __future__ import annotations

import argparse
import json
import logging
import re
import shutil
import sys
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import date
from pathlib import Path

from rdflib import RDF, Graph, Literal, URIRef
from rdflib.namespace import SKOS

REPO = Path(__file__).resolve().parents[1]
BUILD = REPO / "build"
OUT_DEFAULT = REPO / "website" / "data" / "kg"
log = logging.getLogger("export")

ENTITY_SHARDS = 1024  # power of two; the reader masks djb2(id) with ENTITY_SHARDS - 1
COMPOUND_SHARDS = 256
BIG_RECORD_BYTES = 200_000  # larger records move to big/<id>.json
SEARCH_SPLIT_AT = 3000  # a 2-char search shard with more entries is split into 3-char shards
SEARCH_TOP_KEEP = 800  # …and its 2-char file keeps only the best-connected entries
MAX_LABEL = 140
MAX_TOKENS = 6

# checkpoints, newest first (mirrors the rebuild's stage order)
CHECKPOINTS = [
    "17_chebi.rdf",
    "16_clean.rdf",
    "15b_references.rdf",
    "15a_cmaup.rdf",
    "15_named_coconut.rdf",
    "14_named.rdf",
    "13_npclass.rdf",
]

# role codes shared with poppy-kg.js
ROLE_CODE = {"Plant": "P", "Compound": "C", "Target": "T", "Effect": "E", "Citation": "R"}

# canonical direction for each inverse pair: (canonical predicate, display name)
CANON = {
    "hasCompound": ("hasCompound", False),
    "isDerivedFrom": ("hasCompound", True),
    "hasClinicalStudy": ("hasClinicalStudy", False),
    "isClinicalStudyFor": ("hasClinicalStudy", True),
    "targetsPathway": ("targets", False),
    "pathwayTargetedBy": ("targets", True),
    "hasTherapeuticEffect": ("hasTherapeuticEffect", False),
    "therapeuticDueTo": ("hasTherapeuticEffect", True),
    "hasPaper": ("hasPaper", False),
    "isPaperFor": ("hasPaper", True),
    "hasIngredientClinicalStudy": ("hasIngredientClinicalStudy", False),
    "isIngredientClinicalStudyFor": ("hasIngredientClinicalStudy", True),
}
CHEM_CLASSES = {
    "ChemicalConcept",
    "Carotenoid",
    "DietaryFiber",
    "Isoprenoid",
    "Phytosterol",
    "Polyphenol",
    "Polysaccharide",
    "Saponin",
    "Unknown",
}
XREF_PATTERNS = [  # (label, regex on the URI) — rendered as links on the Explore page
    ("ChEBI", re.compile(r"CHEBI_(\d+)$")),
    ("PubChem CID", re.compile(r"pubchem\.ncbi\.nlm\.nih\.gov/compound/(\d+)$")),
    ("ChEMBL", re.compile(r"(CHEMBL\d+)$")),
    ("HMDB", re.compile(r"(HMDB\d+)$")),
    ("DrugBank", re.compile(r"drugbank\.com/drugs/(DB\d+)$")),
    ("KEGG", re.compile(r"kegg\.jp/entry/(\w+)$")),
]
STOP_TOKENS = {
    "acid", "and", "of", "the", "var", "subsp", "x", "l", "f", "ssp", "cv", "in", "on", "for",
    "with", "to", "a", "an", "by", "vs", "versus", "study", "trial", "effect", "effects",
    "patients", "healthy", "subjects", "adults", "children", "versus", "randomized", "phase",
}  # fmt: skip


# ── helpers shared with website/poppy-kg.js (keep in sync) ──────────────────────────────────
def djb2(s: str) -> int:
    h = 5381
    for ch in s:
        h = ((h * 33) ^ ord(ch)) & 0xFFFFFFFF
    return h


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", str(s or ""))
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


# ── name handling ─────────────────────────────────────────────────────────────────────────
def local(u) -> str:
    return re.split(r"[#/]", str(u))[-1]


SMILES_CHARS = set("=#@[]()/\\")


def looks_smiles(s: str) -> bool:
    return " " not in s and sum(c in SMILES_CHARS for c in s) >= 2 and not re.search(r"[a-z]{4}", s)


def systematicness(s: str) -> float:
    """0 for a trivial name ('Curcumin'), higher for IUPAC-like strings."""
    if not s:
        return 9.0
    return sum(c in "0123456789,[](){}~" for c in s) / len(s)


def clean_iupac(s: str) -> str:
    return re.sub(r"~\{([^}]*)\}", r"\1", s)


def best_compound_name(names, iupacs, formula, inchikey):
    """Pick a human display name; returns (label, is_trivial_name)."""
    cands = []
    for n in names:
        n = clean_iupac(n.strip())
        if not n or looks_smiles(n) or re.fullmatch(r"[A-Z]{14}-[A-Z]{10}-[A-Z]", n):
            continue
        cands.append(n)
    trivial = [n for n in cands if systematicness(n) < 0.08 and len(n) <= 70]
    if trivial:
        # most frequent spelling first, then shortest
        cnt = Counter(trivial)
        return sorted(cnt, key=lambda n: (-cnt[n], len(n), n))[0], True
    pool = cands + [clean_iupac(i) for i in iupacs if i]
    if pool:
        return sorted(pool, key=lambda n: (len(n), n))[0], False
    if formula:
        return formula, False
    return inchikey or "", False


def plant_label(lbl: str) -> str:
    """'Tetradium Ruticarpum' → 'Tetradium ruticarpum' (lower-case specific epithet)."""
    w = lbl.strip().split()
    if len(w) >= 2 and w[0][:1].isupper() and w[1][:1].isupper() and w[1].isalpha():
        w[1] = w[1].lower()
    return " ".join(w)


def trunc(s: str, n=MAX_LABEL) -> str:
    s = re.sub(r"\s+", " ", str(s)).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def fmt_num(v: str) -> str:
    try:
        return f"{float(v):.2f}".rstrip("0").rstrip(".")
    except ValueError:
        return v


def dump(path: Path, obj) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    path.write_text(data, encoding="utf-8")
    return len(data.encode("utf-8"))


# ── export ────────────────────────────────────────────────────────────────────────────────
def pick_checkpoint(arg):
    if arg:
        return Path(arg)
    for c in CHECKPOINTS:
        if (BUILD / c).exists():
            return BUILD / c
    sys.exit("No rebuild checkpoint found in build/ — run scripts/rebuild_ontology.py first.")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--rdf", help="checkpoint to export (default: newest in build/)")
    ap.add_argument("--out", default=str(OUT_DEFAULT), help="output dir (replaced)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")

    src = pick_checkpoint(args.rdf)
    t0 = time.time()
    g = Graph()
    g.parse(str(src), format="xml")
    log.info("loaded %s: %s triples (%.0fs)", src.name, f"{len(g):,}", time.time() - t0)

    # ── 1. collect literals + types per subject (single pass) ──
    types = defaultdict(set)
    lits = defaultdict(lambda: defaultdict(list))
    xrefs = defaultdict(list)
    obj_triples = []
    for s, p, o in g:
        if not isinstance(s, URIRef):
            continue
        pl = local(p)
        if p == RDF.type:
            types[s].add(local(o))
        elif isinstance(o, Literal):
            lits[s][pl].append(str(o))
        elif p == SKOS.exactMatch:
            xrefs[s].append(str(o))
        elif pl in CANON and isinstance(o, URIRef):
            obj_triples.append((s, pl, o))
    del g
    log.info(
        "indexed %s subjects, %s relationship triples", f"{len(types):,}", f"{len(obj_triples):,}"
    )

    # ── 2. roles ──
    effect_objs = {o for s, p, o in obj_triples if p == "hasTherapeuticEffect"}
    effect_objs |= {s for s, p, o in obj_triples if p == "therapeuticDueTo"}

    def role_of(u):
        ts = types.get(u, set())
        if "Plant" in ts:
            return "Plant"
        if ts & CHEM_CLASSES or local(u).startswith("Chemical_"):
            return "Compound"
        if "Pathway" in ts:
            return "Target"
        if "TherapeuticEffect" in ts or u in effect_objs:
            return "Effect"
        if "ClinicalTrial" in ts or "ScientificPaper" in ts:
            return "Citation"
        return None

    role = {}
    for u in set(types) | {s for s, _, _ in obj_triples} | {o for _, _, o in obj_triples}:
        r = role_of(u)
        if r:
            role[u] = r

    # ── 3. canonical, de-duplicated edges ──
    edges = set()
    for s, p, o in obj_triples:
        pred, flip = CANON[p]
        a, b = (o, s) if flip else (s, o)
        if a in role and b in role and a != b:
            edges.add((a, pred, b))
    log.info("%s distinct edges between typed entities", f"{len(edges):,}")

    # ── 4. scope: plants → their compounds → everything linked to those ──
    plants = {u for u, r in role.items() if r == "Plant"}
    compounds = {b for a, p, b in edges if p == "hasCompound" and a in plants}
    core = plants | compounds
    scope = set(core)
    for a, p, b in edges:
        if a in core and role[b] not in ("Plant", "Compound"):
            scope.add(b)
        if b in core and role[a] not in ("Plant", "Compound"):
            scope.add(a)
    edges = {(a, p, b) for a, p, b in edges if a in scope and b in scope}
    excluded = Counter(role[u] for u in role if u not in scope)
    log.info(
        "in scope: %s entities, %s edges; excluded %s",
        f"{len(scope):,}",
        f"{len(edges):,}",
        dict(excluded),
    )

    # ── 5. ids, labels, props ──
    eid = {u: local(u) for u in scope}
    assert len(set(eid.values())) == len(eid), "local-name collision between entities"
    labels, alts, props, extra = {}, {}, {}, {}
    comp_attr = {}
    for u in scope:
        r, L = role[u], lits.get(u, {})
        first = lambda k: (L.get(k) or [""])[0]  # noqa: E731
        p, alt = [], []
        if r == "Plant":
            labels[u] = plant_label(first("label") or eid[u])
            if first("hasTaxon"):
                p.append(
                    [
                        "NCBI Taxonomy",
                        "https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id="
                        + first("hasTaxon"),
                    ]
                )
            for k, name in (("hasFamily", "Family"), ("hasGenus", "Genus")):
                if first(k):
                    p.append([name, first(k)])
            syn = sorted(set(L.get("hasSynonym", [])) - {labels[u]}, key=len)[:6]
            if syn:
                p.append(["Name variants", "; ".join(syn)])
                alt = [s_ for s_ in syn if norm(s_) != norm(labels[u])][:3]
        elif r == "Compound":
            names = L.get("hasCommonName", []) + L.get("label", [])
            iupacs = L.get("hasIUPACName", [])
            formula, ik = first("hasMolecularFormula"), first("hasInChIKey")
            lbl, trivial = best_compound_name(names, iupacs, formula, ik)
            labels[u] = lbl
            syn = sorted(
                {
                    clean_iupac(n)
                    for n in names
                    if n != lbl
                    and not looks_smiles(n)
                    and systematicness(n) < 0.08
                    and len(n) <= 70
                },
                key=len,
            )[:4]
            alt = syn
            if syn:
                p.append(["Synonyms", "; ".join(syn)])
            if iupacs:
                p.append(["IUPAC name", clean_iupac(sorted(iupacs, key=len)[0])])
            if formula:
                p.append(["Molecular formula", formula])
            mws = sorted({fmt_num(v) for v in L.get("hasMolecularWeight", [])}, key=float)
            if mws:
                p.append(["Molecular weight", " / ".join(mws[:2])])
            if ik:
                p.append(["InChIKey", ik])
            smi = first("hasCanonicalSMILES") or first("hasSMILES")
            if smi:
                p.append(["SMILES", smi])
            cls = sorted(types[u] & (CHEM_CLASSES - {"ChemicalConcept", "Unknown"}))
            if cls:
                p.append(["Phytochemical class", ", ".join(cls)])
            for k, name in (
                ("hasNPClassifierPathway", "NPClassifier pathway"),
                ("hasNPClassifierSuperclass", "NPClassifier superclass"),
                ("hasNPClassifierClass", "NPClassifier class"),
            ):
                vals = sorted(set(L.get(k, [])))
                if vals:
                    p.append([name, "; ".join(vals)])
            if L.get("hasATC"):
                p.append(["ATC", "; ".join(sorted(set(L["hasATC"])))])
            seen = set()
            for x in sorted(set(xrefs.get(u, []))):
                for name, rx in XREF_PATTERNS:
                    if rx.search(x) and (name, x) not in seen:
                        seen.add((name, x))
                        p.append([name, x])
                        break
            extra[u] = {"pubchem": lbl if trivial else ""}
            comp_attr[u] = {"n": lbl, "f": formula, "mw": mws[0] if mws else "", "ik": ik}
            if ik:
                alt.append(ik)  # indexed under its first block (see index_name)
        elif r == "Target":
            labels[u] = first("label") or first("hasValue") or eid[u]
            gene = first("hasGene")
            for k, name in (
                ("hasGene", "hasGene"),
                ("hasUniProt", "hasUniProt"),
                ("hasChEMBLId", "ChEMBL target"),
                ("hasTargetClass", "Target class"),
            ):
                if first(k):
                    p.append([name, first(k)])
            if gene:
                alt.append(gene)
        elif r == "Effect":
            lbl = first("label") or first("hasValue") or eid[u]
            labels[u] = lbl.replace("_", " ")
        else:  # Citation: trial or paper
            if "ClinicalTrial" in types[u]:
                nct = first("hasNCTId")
                labels[u] = first("label") or nct or eid[u]
                if nct.startswith("NCT"):
                    extra[u] = {"nct": nct}
                p.append(["Evidence type", "Clinical trial"])
                if nct:
                    p.append(["NCT number", nct])
                for k, name in (
                    ("hasPhase", "Phase"),
                    ("hasStatus", "Status"),
                    ("hasCondition", "Conditions"),
                    ("hasIntervention", "Interventions"),
                ):
                    vals = sorted(set(L.get(k, [])))
                    if vals:
                        more = f"; … +{len(vals) - 12} more" if len(vals) > 12 else ""
                        txt = "; ".join(
                            (
                                v.replace("_", " ").title()
                                if k != "hasIntervention" and k != "hasCondition"
                                else v
                            )
                            for v in vals[:12]
                        )
                        p.append([name, txt + more])
            else:
                doi = first("hasDOI")
                labels[u] = first("label") or doi or eid[u]
                if doi:
                    extra[u] = {"doi": doi}
                p.append(["Evidence type", "Publication"])
                if first("hasEvidenceText"):
                    p.append(["Citation", first("hasEvidenceText")])
        labels[u] = trunc(labels[u])
        props[u], alts[u] = p, alt

    # ── 6. adjacency ──
    preds = sorted({p for _, p, _ in edges})
    pidx = {p: i for i, p in enumerate(preds)}
    adj = defaultdict(list)
    for a, p, b in edges:
        adj[a].append((pidx[p], b, 1))
        adj[b].append((pidx[p], a, 0))
    deg = {u: len({n for _, n, _ in adj[u]}) for u in scope}

    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    rc_order = {"P": 0, "C": 1, "T": 2, "E": 3, "R": 4}

    # ── 7. entity shards ──
    shards = defaultdict(dict)
    big_n = 0
    total_bytes = 0
    for u in scope:
        r = role[u]
        x = sorted(
            ([pi, eid[v], labels[v], ROLE_CODE[role[v]], deg[v], d] for pi, v, d in adj[u]),
            key=lambda t: (rc_order[t[3]], -t[4], t[2]),
        )
        rec = {"l": labels[u], "r": ROLE_CODE[r], "n": deg[u]}
        if props[u]:
            rec["p"] = props[u]
        rec.update({k: v for k, v in extra.get(u, {}).items() if v})
        rec["x"] = x
        size = len(json.dumps(rec, ensure_ascii=False, separators=(",", ":")))
        if size > BIG_RECORD_BYTES:
            total_bytes += dump(out / "big" / f"{eid[u]}.json", rec)
            stub = {k: v for k, v in rec.items() if k != "x"}
            stub["big"] = 1
            rec = stub
            big_n += 1
        shards[djb2(eid[u]) & (ENTITY_SHARDS - 1)][eid[u]] = rec
    for b in range(ENTITY_SHARDS):
        total_bytes += dump(out / "e" / f"{b}.json", shards.get(b, {}))
    log.info("entity shards written (%s big records)", big_n)

    # ── 8. compound attribute shards (Download slice builder) ──
    cshards = defaultdict(dict)
    for u, a in comp_attr.items():
        cshards[djb2(eid[u]) & (COMPOUND_SHARDS - 1)][eid[u]] = {k: v for k, v in a.items() if v}
    for b in range(COMPOUND_SHARDS):
        total_bytes += dump(out / "c" / f"{b}.json", cshards.get(b, {}))

    # ── 9. search shards ──
    sidx = defaultdict(dict)  # key -> {id: entry}

    def index_name(u, name, is_alt):
        toks = norm(name).split()
        if not toks:
            return
        if re.fullmatch(r"[A-Z]{14}-[A-Z]{10}-[A-Z]", name):
            toks = toks[:1]  # InChIKey: only the skeleton block is a useful search key
        for i, t in enumerate(toks[:MAX_TOKENS]):
            if len(t) < 2 or (i > 0 and (t in STOP_TOKENS or t[0].isdigit())):
                continue
            k = t[:2]
            if eid[u] in sidx[k]:
                prev = sidx[k][eid[u]]
                if is_alt and not prev[4]:
                    prev[4] = name  # label and an alt share this shard: keep the alt to match on
                continue
            sidx[k][eid[u]] = [
                eid[u],
                labels[u],
                ROLE_CODE[role[u]],
                deg[u],
                name if is_alt else "",
            ]

    for u in scope:
        lbl = labels[u]
        # systematic (IUPAC-like) compound labels are not indexed: their tokens ("methyl",
        # "hydroxy", "2r") would swamp the shards. Those compounds are found by InChIKey, synonym,
        # or via their plants.
        # papers are labelled by DOI and trials carry NCT ids: both are looked up directly by id
        # in poppy-kg.js (DOI/NCT patterns), so only trial *titles* go into the word index
        if role[u] == "Citation" and "ClinicalTrial" not in types[u]:
            continue
        if role[u] != "Compound" or systematicness(lbl) < 0.08:
            index_name(u, lbl, False)
        for a in alts[u]:
            index_name(u, a, True)

    split = []
    for k, entries in sidx.items():
        vals = sorted(entries.values(), key=lambda e: -e[3])
        if len(vals) > SEARCH_SPLIT_AT:
            split.append(k)
            sub = defaultdict(list)
            for e in vals:
                # file the entry under every 3-char prefix of its tokens that start with k
                k3s = {
                    t[:3]
                    for t in (norm(e[1]) + " " + norm(e[4])).split()
                    if t.startswith(k) and len(t) >= 3
                }
                for k3 in k3s:
                    sub[k3].append(e)
            for k3, ev in sub.items():
                total_bytes += dump(out / "s" / f"{k3}.json", ev)
            vals = vals[:SEARCH_TOP_KEEP]
        total_bytes += dump(out / "s" / f"{k}.json", vals)

    # ── 10. meta ──
    counts = Counter(role[u] for u in scope)
    pred_counts = Counter(p for _, p, _ in edges)

    def by_deg(r, n):
        return [
            eid[u] for u in sorted((u for u in scope if role[u] == r), key=lambda u: -deg[u])[:n]
        ]

    trials = sum(1 for u in scope if "ClinicalTrial" in types[u])
    plant_trials = len({b for a, p, b in edges if p == "hasClinicalStudy" and role[a] == "Plant"})
    meta = {
        "version": date.today().isoformat(),
        "source_checkpoint": src.name,
        "entity_shards": ENTITY_SHARDS,
        "compound_shards": COMPOUND_SHARDS,
        "preds": preds,
        "search_split": sorted(split),
        "counts": {
            "plants": counts["Plant"],
            "compounds": counts["Compound"],
            "targets": counts["Target"],
            "effects": counts["Effect"],
            "clinical_trials": trials,
            "plant_clinical_trials": plant_trials,
            "papers": counts["Citation"] - trials,
            "relationships": len(edges),
            "by_predicate": dict(pred_counts),
        },
        "excluded": dict(excluded),
        "featured": {
            "plants": by_deg("Plant", 60),
            "targets": by_deg("Target", 20),
            "compounds": by_deg("Compound", 20),
        },
    }
    dump(out / "meta.json", meta)
    log.info("meta: %s", json.dumps(meta["counts"]))
    log.info("wrote %s (%.1f MB) in %.0fs", out, total_bytes / 1e6, time.time() - t0)


if __name__ == "__main__":
    main()
