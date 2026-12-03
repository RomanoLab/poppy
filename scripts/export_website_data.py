#!/usr/bin/env python
"""Export the POPPy ontology (v2.5 N-Triples) to the website's static, sharded JSON data layer.

    python scripts/export_website_data.py \\
        --nt build/v2.5/poppy_v2.5.nt.gz \\
        --module build/v2.5/poppy_v2.5_drugcentral_chembl.nt \\
        --names build/v2.5/plants_index_v25.json

Streams the release files (gzip or plain N-Triples, one triple per line, as written by
scripts/finalize_nt.py) and replaces website/data/kg/ (see website/poppy-kg.js for the reader):

    meta.json        version, counts, predicate table, source/licence table, search splits, featured ids
    s/<key>.json     search shards — key = first 2 (or 3, for crowded prefixes) chars of each
                     normalized name token; entry = [id, label, roleCode, degree, alt]
    e/<b>.json       entity shards — b = djb2(id) & (ENTITY_SHARDS-1);
                     record = {l, r, n, k?, c?, syn?, p?, doi?, nct?, lic?, bio?, x}
                     x   = neighbours [predIdx, id, label, roleCode, degree, out(1)/in(0), src, q, note?]
                     src = source bitmask (meta.sources), q = qualifier bitmask (meta.qualifiers),
                     note = short text about the neighbour (a trial's phase)
                     bio = bioactivity rows [otherId, otherLabel, type, relation, value, unit, ref]
    big/<id>.json    full record of a very high-degree entity (its shard copy has big:1)
    c/<b>.json       compact compound attributes for the Download slice builder —
                     b = djb2(id) & (COMPOUND_SHARDS-1); {id: {n, f, mw, ik}}

Scope = the browsable resource: plants with at least one compound, every compound linked to them,
the genes / protein targets / mechanisms / trials / papers / plant-disease associations of those,
and the pathways and Disease Ontology terms of the in-scope genes. Gene-gene interactions and
anything unreachable from a plant are left out (counted in meta.json["excluded"]).

Sources are kept per link (`src`), so the site can label them and the Download page can leave out
links that rest on CMAUP alone (CMAUP publishes no licence terms; see CLAUDE.md "Open issues").
"""

from __future__ import annotations

import argparse
import gzip
import json
import logging
import re
import shutil
import time
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
V25 = REPO / "build" / "v2.5"
OUT_DEFAULT = REPO / "website" / "data" / "kg"
log = logging.getLogger("export")

VERSION = "POPPy v2.5"
ENTITY_SHARDS = 1024  # power of two; the reader masks djb2(id) with ENTITY_SHARDS - 1
COMPOUND_SHARDS = 256
BIG_RECORD_BYTES = 200_000  # larger records move to big/<id>.json
SEARCH_SPLIT_AT = 3000  # a 2-char search shard with more entries is split into 3-char shards
SEARCH_TOP_KEEP = 800  # …and its 2-char file keeps only the best-connected entries
MAX_LABEL = 140
MAX_TOKENS = 6

PH = "http://www.semanticweb.org/orestah/ontologies/2024/9/phytotherapies#"
CX = "http://jdr.bio/ontologies/comptox.owl#"
RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type"
RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label"
SKOS = "http://www.w3.org/2004/02/skos/core#"

# role codes shared with poppy-kg.js; "Effect" is shown as "Therapeutic", "Citation" as "Research"
ROLE_CODE = {"Plant": "P", "Compound": "C", "Target": "T", "Effect": "E", "Citation": "R"}
TYPE_ROLE = {  # rdf:type local name -> (role, kind shown on the page)
    "Plant": ("Plant", "Plant"),
    "ChemicalConcept": ("Compound", "Compound"),
    "NonCompoundConstituent": ("Compound", "Reported constituent"),
    "Gene": ("Target", "Gene"),
    "ProteinTarget": ("Target", "Protein target"),
    "Pathway": ("Target", "Pathway"),
    "Disease": ("Effect", "Disease (Disease Ontology)"),
    "DiseaseConcept": ("Effect", "Disease (ICD-11)"),
    "MechanismOfAction": ("Effect", "Mechanism of action"),
    "ClinicalTrial": ("Citation", "Clinical trial"),
    "ScientificPaper": ("Citation", "Publication"),
}

# sources: bit -> (name, licence, url). Order matters for the chips on the site.
SOURCES = [
    (1, "COCONUT", "CC0 1.0", "https://coconut.naturalproducts.net/"),
    (2, "CMAUP", "No stated licence — shown for browsing, not included in downloads", "https://bidd.group/CMAUP/"),
    (4, "Dr. Duke's", "Public domain (USDA)", "https://phytochem.nal.usda.gov/"),
    (8, "DrugCentral / ChEMBL", "CC BY-SA 4.0 (separate module)", "https://drugcentral.org/"),
    (16, "ComptoxAI", "Per ComptoxAI (licence confirmation pending)", "https://comptox.ai/"),
]  # fmt: skip
COCONUT, CMAUP, DUKE, MODULE, COMPTOX = 1, 2, 4, 8, 16

# object predicates -> (canonical predicate, source bits, qualifier bits)
EDGE_PREDS = {
    "hasCompound": ("hasCompound", 0, 0),
    "hasCompoundPerCOCONUT": ("hasCompound", COCONUT, 0),
    "hasCompoundPerCMAUP": ("hasCompound", CMAUP, 0),
    "hasCompoundPerDrDuke": ("hasCompound", DUKE, 0),
    "hasCompoundFamilyUnreplicated": ("hasCompound", 0, 1),
    "hasReportedConstituent": ("hasReportedConstituent", DUKE, 0),
    "hasClinicalStudy": ("hasClinicalStudy", CMAUP, 0),
    "hasPaper": ("hasPaper", 0, 0),
    "hasPaperPerCOCONUT": ("hasPaper", COCONUT, 0),
    "hasPaperPerDrDuke": ("hasPaper", DUKE, 0),
    "compoundTargetsGene": ("targetsGene", CMAUP, 0),
    "targetsProtein": ("targetsProtein", MODULE, 0),
    "hasMechanismOfAction": ("hasMechanismOfAction", MODULE, 0),
    "geneInPathway": ("geneInPathway", COMPTOX, 0),
    "geneAssociatedWithDisease": ("geneAssociatedWithDisease", COMPTOX, 0),
    "associatedWithDisease": ("associatedWithDisease", CMAUP, 0),
    "associatedWithDiseaseByTarget": ("associatedWithDisease", CMAUP, 2),
    "associatedWithDiseaseByTranscriptomeReversion": ("associatedWithDisease", CMAUP, 4),
    "associatedWithDiseaseByIngredientTrial": ("associatedWithDisease", CMAUP, 8),
    "associatedWithDiseaseByPlantTrial": ("associatedWithDisease", CMAUP, 16),
    "exactMatch": ("sameAs", MODULE, 0),  # ProteinTarget (module) -> Gene; other targets ignored
}
QUALIFIERS = {
    1: "Only member of its plant family reported with this compound (weak evidence)",
    2: "Associated through a protein target",
    4: "Associated through transcriptome reversion",
    8: "Associated through a trial of an ingredient",
    16: "Associated through a trial of the plant",
}

# literal predicates kept (by local name)
KEEP_LITS = {
    "label", "altLabel", "commonName", "hasCommonName", "scientificSynonym", "hasTaxon",
    "taxonomicFamily", "taxonomicGenus", "hasGenus", "taxonomyStatus", "hasIUPACName",
    "hasMolecularFormula", "mw", "logp", "tpsa", "qed", "ro5_violations", "hbd", "hba",
    "hasInChIKey", "hasSMILES", "hasCanonicalSMILES", "heuristicPhytochemicalClass",
    "npClassifierPathway", "npClassifierSuperclass", "npClassifierClass", "classyfireSuperclass",
    "classyfireClass", "classyfireSubclass", "coconutId", "labelIsPlaceholder", "hasATC",
    "geneSymbol", "typeOfGene", "xrefNcbiGene", "xrefHGNC", "xrefEnsembl", "xrefOMIM",
    "pathwayId", "sourceDatabase", "xrefDiseaseOntology", "icd11Code", "diseaseCategory",
    "hasNCTId", "trialPhase", "trialCondition", "hasDOI", "dukeReferenceCode", "hasValue",
    "targetClass", "rescuedInVersion",
}  # fmt: skip
BIO_LITS = {"activityType", "activityRelation", "activityValue", "activityUnit", "hasReferenceText"}
BIO_OBJS = {"activityCompound", "activityTarget", "hasReference"}

XREF_PATTERNS = [  # (label, regex on the URI) — rendered as links on the Explore page
    ("PubChem CID", re.compile(r"pubchem\.ncbi\.nlm\.nih\.gov/compound/(\d+)$")),
    ("ChEBI", re.compile(r"CHEBI[_:](\d+)$")),
    ("ChEMBL", re.compile(r"(CHEMBL\d+)$")),
    ("HMDB", re.compile(r"(HMDB\d+)$")),
    ("DrugBank", re.compile(r"(DB\d{5})$")),
    ("KEGG", re.compile(r"kegg\.jp/entry/(\w+)$")),
    ("UniProt", re.compile(r"uniprot\.org/uniprot(?:kb)?/(\w+)")),
]
STOP_TOKENS = {
    "acid", "and", "of", "the", "var", "subsp", "x", "l", "f", "ssp", "cv", "in", "on", "for",
    "with", "to", "a", "an", "by", "vs", "versus", "study", "trial", "effect", "effects",
    "patients", "healthy", "subjects", "adults", "children", "randomized", "phase", "disease",
    "diseases", "disorder", "disorders", "other", "unspecified", "pathway",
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


# ── N-Triples ─────────────────────────────────────────────────────────────────────────────
UNESC = re.compile(r"\\(u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|.)")


def _unesc(m):
    c = m.group(1)
    if c[0] in "uU" and len(c) > 1:
        return chr(int(c[1:], 16))
    return {"n": "\n", "r": "\r", "t": "\t"}.get(c, c)


def parse_obj(o: str):
    """-> (is_literal, value, lang). IRIs come back without <>."""
    if o[0] == "<":
        return False, o[1:-1], ""
    if o[0] == '"':
        end = o.rfind('"')
        val = o[1:end]
        if "\\" in val:
            val = UNESC.sub(_unesc, val)
        tail = o[end + 1 :]
        return True, val, tail[1:] if tail.startswith("@") else ""
    return None, o, ""  # blank node


def read_nt(path: Path):
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as fh:
        for line in fh:
            if not line.startswith("<"):
                continue
            s, p, rest = line.split(" ", 2)
            rest = rest.rstrip()
            if rest.endswith(" ."):
                rest = rest[:-2]
            yield s[1:-1], p[1:-1], rest


def lname(iri: str) -> str | None:
    """Local name of a POPPy/ComptoxAI IRI (entity ids are unique across both), else None."""
    if iri.startswith(PH):
        return iri[len(PH) :]
    if iri.startswith(CX):
        return iri[len(CX) :]
    return None


# ── name handling ─────────────────────────────────────────────────────────────────────────
def systematicness(s: str) -> float:
    """0 for a trivial name ('Curcumin'), higher for IUPAC-like strings."""
    if not s:
        return 9.0
    return sum(c in "0123456789,[](){}~" for c in s) / len(s)


def plant_label(lbl: str) -> str:
    """'Tetradium Ruticarpum' → 'Tetradium ruticarpum' (lower-case specific epithet)."""
    w = lbl.strip().split()
    if len(w) >= 2 and w[0][:1].isupper() and w[1][:1].isupper() and w[1].isalpha():
        w[1] = w[1].lower()
    return " ".join(w)


def split_names(s: str):
    return [x.strip() for x in str(s or "").split(";") if x.strip()]


def trunc(s: str, n=MAX_LABEL) -> str:
    s = re.sub(r"\s+", " ", str(s)).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def fmt_num(v: str) -> str:
    try:
        return f"{float(v):.2f}".rstrip("0").rstrip(".")
    except ValueError:
        return v


def uniq(seq):
    seen, out = set(), []
    for x in seq:
        k = x.casefold()
        if x and k not in seen:
            seen.add(k)
            out.append(x)
    return out


def dump(path: Path, obj) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    path.write_text(data, encoding="utf-8")
    return len(data.encode("utf-8"))


# ── export ────────────────────────────────────────────────────────────────────────────────
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument(
        "--nt", default=str(V25 / "poppy_v2.5.nt.gz"), help="core N-Triples (.nt/.nt.gz)"
    )
    ap.add_argument(
        "--module",
        default=str(V25 / "poppy_v2.5_drugcentral_chembl.nt"),
        help="DrugCentral/ChEMBL module N-Triples ('' to skip)",
    )
    ap.add_argument(
        "--names",
        default=str(V25 / "plants_index_v25.json"),
        help="previous website plants_index.json whose curated common names / synonyms are kept",
    )
    ap.add_argument("--out", default=str(OUT_DEFAULT), help="output dir (replaced)")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s", datefmt="%H:%M:%S")
    t0 = time.time()

    # ── 1. stream the release files ──
    types = defaultdict(set)
    lits = defaultdict(lambda: defaultdict(list))  # id -> pred -> [(value, lang)]
    xrefs = defaultdict(list)  # id -> external IRIs (skos:exactMatch)
    edge_src = defaultdict(int)  # (a, pred, b) -> source bits
    edge_q = defaultdict(int)  # (a, pred, b) -> qualifier bits
    bio = defaultdict(dict)  # Bioactivity id -> fields
    module_ids = set()
    n_triples = 0
    files = [(Path(args.nt), False)]
    if args.module:
        files.append((Path(args.module), True))
    for path, is_module in files:
        for s, p, o in read_nt(path):
            n_triples += 1
            sid = lname(s)
            if sid is None:
                continue
            pl = p.rsplit("#", 1)[-1].rsplit("/", 1)[-1]
            is_lit, val, lang = parse_obj(o)
            if is_lit is None:
                continue
            if sid.startswith("Bioactivity_"):
                if pl in BIO_LITS and is_lit:
                    bio[sid][pl] = val
                elif pl in BIO_OBJS and not is_lit:
                    bio[sid][pl] = lname(val) if pl != "hasReference" else val
                continue
            if p == RDF_TYPE:
                t = lname(val)
                if t:
                    types[sid].add(t)
                    if is_module:
                        module_ids.add(sid)
            elif is_lit:
                if pl in KEEP_LITS:
                    lits[sid][pl].append((val, lang))
            elif pl in EDGE_PREDS:
                oid = lname(val)
                if oid is None:
                    if pl == "exactMatch":
                        xrefs[sid].append(val)
                    continue
                pred, src, q = EDGE_PREDS[pl]
                key = (sid, pred, oid)
                edge_src[key] |= src if not (pl == "exactMatch" and not is_module) else 0
                edge_q[key] |= q
        log.info(
            "read %s (%s triples so far, %.0fs)", path.name, f"{n_triples:,}", time.time() - t0
        )

    # ── 2. roles ──
    role, kind = {}, {}
    for u, ts in types.items():
        for t, (r, k) in TYPE_ROLE.items():
            if t in ts:
                role[u], kind[u] = r, k
                break
    edges = {}
    for (a, p, b), src in edge_src.items():
        if a in role and b in role and a != b:
            if p == "sameAs" and not (role[a] == role[b] == "Target"):
                continue
            edges[(a, p, b)] = (src, edge_q[(a, p, b)])
    del edge_src, edge_q
    log.info("%s typed entities, %s distinct edges", f"{len(role):,}", f"{len(edges):,}")

    # ── 3. scope: plants with compounds → their compounds → what those link to ──
    out_e = defaultdict(list)
    for a, p, b in edges:
        out_e[a].append((p, b))
    plants = {
        u
        for u, r in role.items()
        if r == "Plant" and any(p == "hasCompound" for p, _ in out_e.get(u, ()))
    }
    compounds = {
        b for a in plants for p, b in out_e[a] if p in ("hasCompound", "hasReportedConstituent")
    }
    core = plants | compounds
    scope = set(core)
    for a, p, b in edges:  # hop 1: trials, papers, genes, protein targets, mechanisms, diseases
        if a in core and b not in core and role[b] not in ("Plant", "Compound"):
            scope.add(b)
    hop1 = set(scope)
    for (
        a,
        p,
        b,
    ) in edges:  # hop 2: pathways / DO diseases of in-scope genes; genes of protein targets
        if (
            a in hop1
            and role[a] == "Target"
            and p in ("geneInPathway", "geneAssociatedWithDisease", "sameAs")
        ):
            scope.add(b)
    edges = {k: v for k, v in edges.items() if k[0] in scope and k[2] in scope}
    excluded = Counter(kind[u] for u in role if u not in scope)
    log.info(
        "in scope: %s entities, %s edges; excluded %s",
        f"{len(scope):,}",
        f"{len(edges):,}",
        dict(excluded),
    )

    # ── 4. curated names from the previous website index ──
    kept = {}
    if args.names and Path(args.names).exists():
        for r in json.loads(Path(args.names).read_text(encoding="utf-8")):
            kept[r["id"]] = (split_names(r.get("common")), split_names(r.get("syn")))
        log.info("kept names for %s plants from %s", f"{len(kept):,}", args.names)

    # ── 5. labels, props, alts ──
    labels, alts, props, extra, notes = {}, {}, {}, {}, {}
    comp_attr = {}
    for u in scope:
        r, L = role[u], lits.get(u, {})

        def first(k, L=L):
            v = L.get(k)
            return v[0][0] if v else ""

        def allv(k, L=L):
            return uniq(v for v, _ in L.get(k, []))

        p, alt, ex = [["Type", kind[u]]], [], {}
        if r == "Plant":
            labels[u] = plant_label(first("label") or u)
            commons, syns = kept.get(u, ([], []))
            en = [v for v, lg in L.get("commonName", []) if lg in ("", "en")]
            other = [f"{v} [{lg}]" for v, lg in L.get("commonName", []) if lg not in ("", "en")]
            commons = uniq(commons + en + other)[:12]
            syns = uniq(syns + allv("scientificSynonym") + allv("altLabel"))
            syns = [s_ for s_ in syns if norm(s_) != norm(labels[u])][:8]
            if commons:
                ex["c"] = "; ".join(commons)
            if syns:
                ex["syn"] = "; ".join(syns)
            alt = [c.split(" [")[0] for c in commons[:4]] + syns[:3]
            if first("hasTaxon"):
                p.append(
                    [
                        "NCBI Taxonomy",
                        "https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id="
                        + first("hasTaxon"),
                    ]
                )
            for k, name in (
                ("taxonomicFamily", "Family"),
                ("taxonomicGenus", "Genus"),
                ("taxonomyStatus", "Taxonomy status"),
            ):
                if first(k):
                    p.append([name, first(k)])
            if not first("taxonomicGenus") and first("hasGenus"):
                p.append(["Genus", first("hasGenus")])
        elif r == "Compound":
            lbl = first("label") or first("hasCommonName") or first("hasInChIKey") or u
            labels[u] = lbl
            formula, ik = first("hasMolecularFormula"), first("hasInChIKey")
            syn = [
                n
                for n in allv("hasCommonName") + allv("altLabel")
                if n != lbl and systematicness(n) < 0.08 and len(n) <= 70
            ]
            alt = syn[:4]
            if syn:
                p.append(["Synonyms", "; ".join(syn[:6])])
            if first("labelIsPlaceholder"):
                p.append(["Name", "Placeholder (formula + COCONUT id): no common name is known"])
            if first("hasIUPACName"):
                p.append(["IUPAC name", sorted(allv("hasIUPACName"), key=len)[0]])
            if formula:
                p.append(["Molecular formula", formula])
            mw = fmt_num(first("mw")) if first("mw") else ""
            if mw:
                p.append(["Molecular weight", mw])
            if ik:
                p.append(["InChIKey", ik])
            smi = first("hasCanonicalSMILES") or first("hasSMILES")
            if smi:
                p.append(["SMILES", smi])
            desc = [
                (k, n)
                for k, n in (
                    ("logp", "logP"),
                    ("tpsa", "TPSA"),
                    ("qed", "QED"),
                    ("hbd", "H-bond donors"),
                    ("hba", "H-bond acceptors"),
                    ("ro5_violations", "Lipinski violations"),
                )
                if first(k)
            ]
            if desc:
                p.append(
                    ["Descriptors (RDKit)", " · ".join(f"{n} {fmt_num(first(k))}" for k, n in desc)]
                )
            for k, name in (
                ("heuristicPhytochemicalClass", "Phytochemical class (heuristic)"),
                ("npClassifierPathway", "NPClassifier pathway"),
                ("npClassifierSuperclass", "NPClassifier superclass"),
                ("npClassifierClass", "NPClassifier class"),
                ("classyfireSuperclass", "ClassyFire superclass"),
                ("classyfireClass", "ClassyFire class"),
            ):
                vals = [v for v in allv(k) if v != "Unknown"]
                if vals:
                    p.append([name, "; ".join(vals)])
            if first("coconutId"):
                p.append(
                    [
                        "COCONUT",
                        "https://coconut.naturalproducts.net/compounds/" + first("coconutId"),
                    ]
                )
            if L.get("hasATC"):
                p.append(
                    ["ATC code (DrugCentral / ChEMBL · CC BY-SA 4.0)", "; ".join(allv("hasATC"))]
                )
            seen = set()
            for x in sorted(set(xrefs.get(u, []))):
                for name, rx in XREF_PATTERNS:
                    if rx.search(x) and name not in seen:
                        seen.add(name)
                        p.append([name, x])
                        break
            ex["pubchem"] = (
                lbl if systematicness(lbl) < 0.08 and not first("labelIsPlaceholder") else ""
            )
            comp_attr[u] = {"n": lbl, "f": formula, "mw": mw, "ik": ik}
            if ik:
                alt.append(ik)  # indexed under its first block (see index_name)
        elif r == "Target":
            k_ = kind[u]
            if k_ == "Gene":
                sym = first("geneSymbol") or u.upper()
                full = first("commonName") or first("label")
                labels[u] = sym
                if full and full != sym:
                    ex["c"] = full
                    alt.append(full)
                p.append(["Gene symbol", sym])
                if first("typeOfGene"):
                    p.append(["Gene type", first("typeOfGene")])
                if first("xrefNcbiGene"):
                    p.append(
                        ["NCBI Gene", "https://www.ncbi.nlm.nih.gov/gene/" + first("xrefNcbiGene")]
                    )
                if first("xrefHGNC"):
                    hg = first("xrefHGNC")
                    p.append(
                        [
                            "HGNC",
                            "https://www.genenames.org/data/gene-symbol-report/#!/hgnc_id/"
                            + (hg if hg.startswith("HGNC:") else "HGNC:" + hg),
                        ]
                    )
                if first("xrefEnsembl"):
                    p.append(["Ensembl", "https://www.ensembl.org/id/" + first("xrefEnsembl")])
                if first("xrefOMIM"):
                    p.append(["OMIM", "https://omim.org/entry/" + first("xrefOMIM")])
                if first("targetClass"):
                    p.append(["Target class (CMAUP)", first("targetClass")])
            elif k_ == "Pathway":
                labels[u] = first("label") or first("commonName") or first("pathwayId") or u
                if first("pathwayId") and first("pathwayId") != labels[u]:
                    p.append(["Pathway id", first("pathwayId")])
                if first("sourceDatabase"):
                    p.append(["Source database", first("sourceDatabase")])
            else:  # ProteinTarget (DrugCentral / ChEMBL module)
                labels[u] = first("label") or first("hasValue") or u
                ex["lic"] = "CC BY-SA 4.0"
        elif r == "Effect":
            labels[u] = (first("label") or first("hasValue") or u).replace("_", " ")
            if kind[u] == "Mechanism of action":
                labels[u] = labels[u].lower().capitalize()
                ex["lic"] = "CC BY-SA 4.0"
            if first("icd11Code"):
                p.append(["ICD-11 code", first("icd11Code")])
            if first("diseaseCategory"):
                p.append(["Category", first("diseaseCategory")])
            if first("xrefDiseaseOntology"):
                p.append(
                    [
                        "Disease Ontology",
                        "https://disease-ontology.org/?id=" + first("xrefDiseaseOntology"),
                    ]
                )
        else:  # Citation: trial or paper
            if kind[u] == "Clinical trial":
                nct = first("hasNCTId")
                labels[u] = first("label") or nct or u
                if nct.startswith("NCT"):
                    ex["nct"] = nct
                    p.append(["NCT number", nct])
                if first("trialPhase"):
                    notes[u] = "; ".join(allv("trialPhase"))
                    p.append(["Phase", notes[u]])
                conds = allv("trialCondition")
                if conds:
                    more = f"; … +{len(conds) - 12} more" if len(conds) > 12 else ""
                    p.append(["Conditions", "; ".join(conds[:12]) + more])
            else:
                doi = first("hasDOI")
                lbl = first("label") or doi or u
                if doi:
                    ex["doi"] = doi
                    labels[u] = doi
                else:  # Dr. Duke's reference: the label is the full citation
                    labels[u] = lbl
                    p.append(["Citation", lbl])
                    if first("dukeReferenceCode"):
                        p.append(["Dr. Duke's reference code", first("dukeReferenceCode")])
        if u in module_ids and r in ("Target", "Effect"):
            ex["lic"] = "CC BY-SA 4.0"
        if first("rescuedInVersion"):
            p.append(["Note", "Restored in " + first("rescuedInVersion")])
        labels[u] = trunc(labels[u])
        props[u], alts[u], extra[u] = p, alt, ex
    del lits

    # ── 6. bioactivity rows (CMAUP) on both the compound and the gene ──
    bio_rows = defaultdict(list)
    n_bio = 0
    for b in bio.values():
        c, g = b.get("activityCompound"), b.get("activityTarget")
        if c not in scope or g not in scope:
            continue
        ref = b.get("hasReference", "")
        ref = ("PMID:" + ref.rsplit("/", 1)[-1]) if ref else b.get("hasReferenceText", "")
        vals = [
            b.get("activityType", ""),
            b.get("activityRelation", ""),
            fmt_num(b.get("activityValue", "")),
            b.get("activityUnit", ""),
            ref,
        ]
        bio_rows[c].append([g, labels[g]] + vals)
        bio_rows[g].append([c, labels[c]] + vals)
        n_bio += 1
    del bio

    # ── 7. adjacency ──
    preds = sorted({p for _, p, _ in edges})
    pidx = {p: i for i, p in enumerate(preds)}
    adj = defaultdict(list)
    for (a, p, b), (src, q) in edges.items():
        adj[a].append((pidx[p], b, 1, src, q))
        adj[b].append((pidx[p], a, 0, src, q))
    deg = {u: len({t[1] for t in adj[u]}) for u in scope}

    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    rc_order = {"P": 0, "C": 1, "T": 2, "E": 3, "R": 4}

    # ── 8. entity shards ──
    shards = defaultdict(dict)
    big_n = 0
    total_bytes = 0
    for u in scope:
        x = sorted(
            (
                [pi, v, labels[v], ROLE_CODE[role[v]], deg[v], d, src, q]
                + ([notes[v]] if v in notes else [])
                for pi, v, d, src, q in adj[u]
            ),
            key=lambda t: (rc_order[t[3]], -t[4], t[2]),
        )
        rec = {"l": labels[u], "r": ROLE_CODE[role[u]], "n": deg[u], "k": kind[u]}
        if props[u]:
            rec["p"] = props[u]
        rec.update({k: v for k, v in extra[u].items() if v})
        if bio_rows.get(u):
            rec["bio"] = sorted(bio_rows[u], key=lambda t: (t[1], t[2]))
        rec["x"] = x
        size = len(json.dumps(rec, ensure_ascii=False, separators=(",", ":")))
        if size > BIG_RECORD_BYTES:
            total_bytes += dump(out / "big" / f"{u}.json", rec)
            stub = {k: v for k, v in rec.items() if k not in ("x", "bio")}
            stub["big"] = 1
            rec = stub
            big_n += 1
        shards[djb2(u) & (ENTITY_SHARDS - 1)][u] = rec
    for b in range(ENTITY_SHARDS):
        total_bytes += dump(out / "e" / f"{b}.json", shards.get(b, {}))
    del shards
    log.info("entity shards written (%s big records)", big_n)

    # ── 9. compound attribute shards (Download slice builder) ──
    cshards = defaultdict(dict)
    for u, a in comp_attr.items():
        cshards[djb2(u) & (COMPOUND_SHARDS - 1)][u] = {k: v for k, v in a.items() if v}
    for b in range(COMPOUND_SHARDS):
        total_bytes += dump(out / "c" / f"{b}.json", cshards.get(b, {}))

    # ── 10. search shards ──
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
            if u in sidx[k]:
                prev = sidx[k][u]
                if is_alt and not prev[4]:
                    prev[4] = name  # label and an alt share this shard: keep the alt to match on
                continue
            sidx[k][u] = [u, labels[u], ROLE_CODE[role[u]], deg[u], name if is_alt else ""]

    for u in scope:
        lbl = labels[u]
        # Systematic (IUPAC-like) compound labels are not indexed: their tokens would swamp the
        # shards. Papers are looked up by DOI pattern in poppy-kg.js, so only Dr. Duke's
        # citations (no DOI) and trial titles go into the word index.
        if kind[u] == "Publication" and extra[u].get("doi"):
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

    # ── 11. meta ──
    kinds = Counter(kind[u] for u in scope)
    pred_counts = Counter(p for _, p, _ in edges)
    hc = [(a, b) for (a, p, b) in edges if p == "hasCompound"]
    cmaup_only = sum(
        1 for (a, p, b), (src, _) in edges.items() if p == "hasCompound" and src == CMAUP
    )

    def by_deg(r, n, k=None):
        pool = (u for u in scope if role[u] == r and (k is None or kind[u] == k))
        return sorted(pool, key=lambda u: -deg[u])[:n]

    meta = {
        "version": VERSION,
        "source_files": [Path(f).name for f, _ in files],
        "entity_shards": ENTITY_SHARDS,
        "compound_shards": COMPOUND_SHARDS,
        "preds": preds,
        "sources": [
            {"bit": b, "name": n, "licence": lic, "url": url} for b, n, lic, url in SOURCES
        ],
        "qualifiers": {str(k): v for k, v in QUALIFIERS.items()},
        "search_split": sorted(split),
        "counts": {
            "plants": kinds["Plant"],
            "compounds": kinds["Compound"],
            "reported_constituents": kinds["Reported constituent"],
            "genes": kinds["Gene"],
            "protein_targets": kinds["Protein target"],
            "targets": kinds["Gene"] + kinds["Protein target"],
            "pathways": kinds["Pathway"],
            "diseases": kinds["Disease (Disease Ontology)"] + kinds["Disease (ICD-11)"],
            "diseases_icd11": kinds["Disease (ICD-11)"],
            "diseases_doid": kinds["Disease (Disease Ontology)"],
            "mechanisms": kinds["Mechanism of action"],
            "clinical_trials": kinds["Clinical trial"],
            "papers": kinds["Publication"],
            "bioactivity": n_bio,
            "plant_compound_links": len(hc),
            "plant_compound_links_cmaup_only": cmaup_only,
            "relationships": len(edges),
            "by_predicate": dict(pred_counts),
        },
        "excluded": dict(excluded),
        "featured": {
            "plants": by_deg("Plant", 60),
            "targets": by_deg("Target", 20, "Gene"),
            "compounds": by_deg("Compound", 20),
        },
    }
    dump(out / "meta.json", meta)
    log.info("meta: %s", json.dumps(meta["counts"]))
    log.info("wrote %s (%.1f MB) in %.0fs", out, total_bytes / 1e6, time.time() - t0)


if __name__ == "__main__":
    main()
