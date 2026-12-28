# Integracja z repozytorium Remix-Bankier-Flow-Studio-do-Pixabay

Repo: `raportfinansowy24-byte/Remix-Bankier-Flow-Studio-do-Pixabay` (TypeScript, React 19, Vite 8, Express 4, FFmpeg, Gemini API, ElevenLabs/Gemini TTS, Pixabay/Pexels, Supabase). To jest właściwe repo pipeline'u shortów RaportFinansowy24. Stare repo `tworca-shortsow-na-podstawie-newsa-z-bankiepll` ma inną strukturę (`src/server/shortPipeline.ts` itd.) — jego poprawek nie kopiować mechanicznie, tylko adaptować do warstw poniżej.

## Endpointy (server.ts)

| Endpoint | Rola |
|---|---|
| `POST /api/generate-script` | Generowanie scenariusza shorta (`server/gemini.ts`) |
| `POST /api/tts/generate` | Lektor (ElevenLabs/Gemini TTS) |
| `POST /api/stock/auto-match-and-download` | Dobór i pobranie stocku (`server/stockVideo.ts`) |
| `POST /api/assembly/render` | Montaż FFmpeg, napisy ASS, karta końcowa (`server/videoAssembly.ts`) |

## Kontrakt (docs/SOCIAL-VIDEO-AND-SHORTS-QA.md — źródło prawdy)

- Tryby scen: `4-5`, `6-8`, auto; domyślnie 8. **Nie narzucaj sztywnego kontraktu 8 scen / 18 s**, jeśli projekt używa innego zatwierdzonego trybu.
- Długość: twardy zakres 17–28 s (`MIN_SHORT_DURATION_SEC=17`, `OPTIMAL_SHORT_DURATION_SEC=20`, `MAX_SHORT_DURATION_SEC=28` w `server/videoAssembly.ts`), optymalnie ~20–21 s z kartą końcową.
- Budżet lektora: cel ≤45 słów, twardy limit 52 słowa / 395 znaków (`src/utils/scriptQa.ts`: `RETENTION_QA_TARGET_WORDS`, `RETENTION_QA_HARD_MAX_WORDS`, `RETENTION_QA_HARD_MAX_CHARS`).
- Hook: maks. 14 słów, musi zawierać konkretną stawkę/liczbę/konsekwencję (`RETENTION_QA_MAX_HOOK_WORDS`, `hasConcreteNumericToken`).
- Ostatnia scena `payoff_cta` prowadzi do `raport-finansowy24.pl`; karta końcowa z CTA.
- Stock: Pixabay pierwszy, Pexels fallback, Full HD portrait 1080×1920, unikalne klipy.

## Warstwy i pliki (gdzie zmieniać co)

| Warstwa | Pliki | Co zmieniać |
|---|---|---|
| Scenariusz / prompt viralowy | `server/gemini.ts` (`VIRAL_STRATEGY_INSTRUCTIONS`, `transformNewsToScript`) | Hook, retencja, `stockSearchQueries`, rozdzielenie news/offer/calculation/editorial, fact IDs, sceny proof, reguła ZUS (starsza osoba/dokument świadczenia/przelew/wykres, nigdy klucze/domy) |
| QA scenariusza | `src/utils/scriptQa.ts` (`evaluateRetentionQa`, `evaluatePreRenderQa`), `server/semanticLengthQa.ts`, `server/sceneQaNormalization.ts`, `server/generatorQa.ts` | Bramki hooka/długości/CTA/powtórzeń, budżety słów, promocja scen proof |
| Dobór stocku | `server/stockVideo.ts` (`autoMatchAndDownloadStockForScript`, `gatherSceneCandidates`, `gatherSafeFinanceFallbackCandidates`, `isCandidateVisuallyBlocked`, `isSocialContributionContext`, `SOCIAL_CONTRIBUTION_FALLBACK_QUERIES`, `SAFE_FINANCE_FALLBACK_QUERIES`, `HARD_BLOCKED_VISUAL_TERMS`) | Detektory tematów i aliasy zapytań, blokady off-topic, ranking, fallbacki per rola |
| Montaż / napisy | `server/videoAssembly.ts` (`buildAssSubtitlesContent`, `renderFinalShortVideo`), `src/utils/captionStyle.ts` | TTS, FFmpeg, ASS karaoke (`KaraokeGlow` BorderStyle 1 — render-verified, nie zmieniać na 3), karta końcowa CTA |
| Typy scen | `src/types.ts` (`StockSceneClip`: `role`, `stockSearchQueries`, `visualCriteriaPl`, `negativeExclusions`, `voiceoverPl`, `onScreenText` itd.) | Kontrakt danych sceny między Gemini, stockiem i montażem |

## Luki znalezione w audycie #916 i ich właściciele (Remix)

1. **Brak detektora ZUS/payroll w doborze stocku** — scena o składkach wpadała w generyczne fallbacki i trafiał przypadkowy stock (kotek na klawiaturze w pierwszych 3 s). Naprawa w Remix: `isSocialContributionContext` + `SOCIAL_CONTRIBUTION_FALLBACK_QUERIES` promowane przed fallbackami per rola w `gatherSceneCandidates` i `gatherSafeFinanceFallbackCandidates`; kot/psy w scenie ZUS blokowane w `isCandidateVisuallyBlocked` (+ terminy `kitten`, `puppy`, `sleeping cat`, `cat on keyboard` w `HARD_BLOCKED_VISUAL_TERMS`). Test: `scripts/test-social-contribution-stock.ts`.
2. **Napis karaoke przecięty czerwonym blokiem** — próba zmiany `KaraokeGlow` na BorderStyle 3 została cofnięta po renderze FFmpeg/libass (BorderStyle 3 = wypełniony prostokąt nad tekstem; recenzja Codex, PR #23). Wartość 1 w `server/videoAssembly.ts` jest render-verified i pilnuje jej test `scripts/test-karaoke-glow-border.ts`. Przyczyny defektu #916 szukać w tagach `\bord`/`\blur` i kolorach glow, nie w BorderStyle.
3. **Hook wizualny sprzeczny z tezą** — lektor mówi o składkach, obraz pokazuje kotka. Naprawa: prompt Gemini (reguła ZUS + aliasy payroll w `stockSearchQueries.specific`) + blokady semantyczne stocku; brak zgodnego klipu = fallback finansowy albo blocker, nigdy przypadkowy stock.
4. **Długość poza rytmem** — trzymać kontrakt Remix: 17–28 s, optymalnie ~20 s, budżet lektora ≤45 słów (twardy 52/395 znaków) przez `scriptQa.ts` i `semanticLengthQa.ts`, bez narzucania 8×18 s trybom 4–5/6–8.

## Testy (package.json)

- QA scenariusza: `npm run test:retention-qa`, `npm run test:claim-validation`
- Stock: `npm run test:social-contribution-stock`
- Napisy/montaż: `npm run test:karaoke-glow-border`, `npm run test:video-assembly-smoke`, `npm run test:assembly-cleanup`, `npm run test:render-drain`
- Pełny gate: `npm run lint && npm run build` + właściwe testy warstwy.

## Sekrety i środowisko (nie wpisywać do repo)

Wymagane po stronie serwera: klucze Gemini, ElevenLabs, Pixabay, Pexels, Supabase (`.env*` jest ignorowane przez git, z wyjątkiem `.env.example`). Klucze nigdy nie trafiają do kodu klienta ani do plików umiejętności.

## Uwagi eksploatacyjne

- `public/assets/aistudio/` zawiera aktywne zasoby MP4 użytkownika — nie usuwać jako scratch bez analizy.
- Zależności: repo używa `bun.lock`; instalacja przez npm wymaga `--legacy-peer-deps` (konflikt peerOptional esbuild w vite 8). Nie commitować wygenerowanego `package-lock.json`.
