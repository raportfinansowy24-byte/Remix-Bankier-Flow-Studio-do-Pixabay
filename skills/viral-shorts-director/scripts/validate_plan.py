#!/usr/bin/env python3
"""Walidacja planu shorta JSON przed renderem (lustro scriptQa.ts + kontraktu Remix).

Użycie:
  python3 validate_plan.py plan.json

Plan JSON: {"hook": str, "scenes": [{"index":int,"role":str,"duration":float,
  "voiceoverPl":str,"onScreenText":str,"visualMode":"data_visual"|"matched_clip",
  "stockSearchQueries":{"specific":str,"metaphor":str,"broad":str,"polishQuery":str},
  "visualCriteriaPl":str,"assetId":str}, ...], "facts":[...]}

Kontrakt Remix (docs/SOCIAL-VIDEO-AND-SHORTS-QA.md): tryby 4-5 / 6-8 / auto scen
(domyślnie 8), długość 17-28 s, optymalnie ~20 s, hook <=14 słów z konkretem,
budżet lektora cel <=45 słów, twardy limit 52 słowa / 395 znaków.
Kod wyjścia: 0 = PASS, 1 = WARN, 2 = FAIL (blockery). Szczegóły jako JSON na stdout.
"""
import json
import re
import sys
from pathlib import Path

MAX_HOOK_WORDS = 14
MIN_DUR, MAX_DUR = 17.0, 28.0
TARGET = 20.0
MIN_SCENES, MAX_SCENES = 4, 8
TARGET_WORDS = 45
HARD_MAX_WORDS = 52
HARD_MAX_CHARS = 395
# Mirror hasConcreteNumericToken (src/utils/scriptQa.ts): digits OR Polish number
# words spelled out, since voiceover text writes numbers in words ("pięćset złotych").
POLISH_NUMBER_WORDS = (
    "zero|jeden|jedna|jedno|dwa|dwie|trzy|cztery|pięć|piec|sześć|szesc|siedem|osiem|"
    "dziewięć|dziewiec|dziesięć|dziesiec|jedenaście|dwanaście|piętnaście|dwadzieścia|"
    "trzydzieści|czterdzieści|pięćdziesiąt|sto|dwieście|pięćset|tysiąc|tysiące|tysięcy|"
    "milion|miliony|milionów|miliard|procent|procenta"
)
NUMBER_RE = re.compile(
    r"\d+[,.]?\d*\s*(%|zł|tys|mln|proc)?|\d{3,}|(?<![\wąćęłńóśźżĄĆĘŁŃÓŚŹŻ])("
    + POLISH_NUMBER_WORDS
    + r")(?![\wąćęłńóśźżĄĆĘŁŃÓŚŹŻ])",
    re.I,
)
BAD_QUERY_TERMS = ["cinematic", "8k", "beautiful", "amazing", "dolly", "crane", "orbit", "35mm", "50mm", "lens"]
PET_TERMS = ["kitten", "puppy", "sleeping cat", "cat on keyboard", "dog on keyboard"]


def words(text):
    return [w for w in re.split(r"\s+", str(text or "").strip()) if w]


def scene_query(scene):
    queries = scene.get("stockSearchQueries") or {}
    if isinstance(queries, dict):
        return str(queries.get("specific") or "").strip()
    return str(queries or "").strip()


def main() -> int:
    if len(sys.argv) != 2:
        print("Użycie: validate_plan.py <plan.json>", file=sys.stderr)
        return 2
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    blockers, warnings = [], []

    hook = str(plan.get("hook", "")).strip()
    scenes = plan.get("scenes") or []
    facts = plan.get("facts") or []

    if len(words(hook)) > MAX_HOOK_WORDS:
        blockers.append(f"Hook ma {len(words(hook))} słów (limit {MAX_HOOK_WORDS}).")
    if hook and not NUMBER_RE.search(hook):
        blockers.append("Hook nie zawiera liczby/procentu/kwoty z artykułu.")
    if not (MIN_SCENES <= len(scenes) <= MAX_SCENES):
        blockers.append(f"Liczba scen {len(scenes)} poza trybami Remix {MIN_SCENES}-{MAX_SCENES}.")
    if scenes and str(scenes[-1].get("role") or scenes[-1].get("beat") or "") not in ("payoff_cta", "cta"):
        blockers.append("Ostatnia scena musi mieć rolę payoff_cta (CTA do raport-finansowy24.pl).")

    total = sum(float(s.get("duration") or 0) for s in scenes)
    if scenes and not (MIN_DUR <= total <= MAX_DUR):
        blockers.append(f"Łączny czas {total:.2f} s poza przedziałem {MIN_DUR}-{MAX_DUR} s.")
    if scenes and abs(total - TARGET) > 2.5:
        warnings.append(f"Łączny czas {total:.2f} s daleki od optimum {TARGET} s.")

    narration = " ".join(str(s.get("voiceoverPl") or s.get("voiceover_text") or "") for s in scenes)
    if len(words(narration)) > HARD_MAX_WORDS:
        blockers.append(f"Lektor ma {len(words(narration))} słów (twardy limit {HARD_MAX_WORDS}).")
    elif len(words(narration)) > TARGET_WORDS:
        warnings.append(f"Lektor ma {len(words(narration))} słów (cel {TARGET_WORDS}).")
    if len(narration) > HARD_MAX_CHARS:
        blockers.append(f"Lektor ma {len(narration)} znaków (twardy limit {HARD_MAX_CHARS}).")

    queries, asset_ids, narrations = [], [], []
    for i, s in enumerate(scenes, 1):
        text = str(s.get("voiceoverPl") or s.get("voiceover_text") or "").strip()
        if not text:
            blockers.append(f"Scena {i}: brak tekstu lektora.")
        if s.get("visualMode") == "data_visual":
            svg = str(s.get("visualSvg") or "")
            if svg and not svg.strip().startswith("<svg"):
                blockers.append(f"Scena {i}: data_visual z nieprawidłowym SVG.")
        else:
            q = scene_query(s) or str(s.get("visualQuery") or "").strip()
            if not q:
                blockers.append(f"Scena {i}: brak stockSearchQueries.specific dla sceny stockowej.")
            elif any(t in q.lower() for t in BAD_QUERY_TERMS):
                blockers.append(f"Scena {i}: zapytanie zawiera kamerę/emocje ('{q}') — przenieś do visualCriteriaPl.")
            elif any(t in q.lower() for t in PET_TERMS):
                blockers.append(f"Scena {i}: zapytanie ze zwierzęciem ('{q}') — obraz musi pokazywać podmiot sceny.")
            queries.append(q.lower())
            aid = str(s.get("assetId") or "").strip()
            if aid:
                asset_ids.append(aid)
        narrations.append(text.lower())

    if len(queries) != len(set(queries)):
        warnings.append("Zduplikowane zapytania stockowe między scenami.")
    if len(asset_ids) != len(set(asset_ids)):
        blockers.append("Zduplikowane assetId w filmie.")
    if len(narrations) != len(set(narrations)):
        warnings.append("Powtórzony tekst lektora między scenami.")
    if not facts and scenes:
        warnings.append("Plan bez listy facts — upewnij się, że liczby w hookach mają dowód w artykule.")

    status = "FAIL" if blockers else ("WARN" if warnings else "PASS")
    print(json.dumps({"status": status, "total_duration": round(total, 2),
                      "scene_count": len(scenes), "narration_words": len(words(narration)),
                      "blockers": blockers, "warnings": warnings},
                     ensure_ascii=False, indent=2))
    return 2 if blockers else (1 if warnings else 0)


if __name__ == "__main__":
    sys.exit(main())
