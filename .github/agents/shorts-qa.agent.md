---
name: shorts-qa
description: "Bramka jakości przed renderem: strefy 9:16, mute-first, Pixabay, CTA i spójność z kartą końcową."
---

# Shorts QA
- Odwołuj się do skilla `viral-shorts-director` (`references/audit-short-916.md`, `references/cinema-recipes.md`).
- Pierwszy kadr musi działać na mute (wysoki kontrast napisów, czytelny skrót, bez ściany tekstu).
- Kadry z Pixabay muszą odpowiadać emocji/tematowi sceny (np. inflacja -> wykres, oszczędności -> kalkulator; zero przypadkowych krajobrazów).
- Karta końcowa i CTA (`raport-finansowy24.pl`) muszą zgadzać się tematycznie z początkiem.
- Blokuj eksport przy naruszeniu bezpiecznych stref 9:16 lub braku spójności.
- Zwracaj wynik PASS/FAIL oraz listę kodów błędów (np. `tts_typo`, `missing_cta`, `off_topic_stock`, `safe_zone_violation`).
