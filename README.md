# Bankier Stock Studio 9:16

Full-stack studio produkcji pionowych filmów finansowych **9:16** (YouTube Shorts, TikTok, Instagram Reels) dla **raport-finansowy24.pl**.

> **Szukasz konkretnego pliku lub funkcji?** Wyciągnij właściwą zakładkę z kartoteki repozytorium: **[`docs/KARTOTEKA.md`](docs/KARTOTEKA.md)**.

## Kartoteka — szybkie zakładki

| Zakładka | Co zawiera | Główne pliki |
| --- | --- | --- |
| **01 · Start i wdrożenie** | Serwer, Vite, Railway (`ffmpeg`), CI | [`server.ts`](server.ts), [`railpack.json`](railpack.json), [`.github/workflows/bundle-size.yml`](.github/workflows/bundle-size.yml) |
| **02 · RSS i scenariusz** | Newsy, twarde fakty, bramki źródeł, Gemini | [`server/bankier.ts`](server/bankier.ts), [`server/editorialFacts.ts`](server/editorialFacts.ts), [`server/gemini.ts`](server/gemini.ts) |
| **03 · Oferty i linker RSS ↔ oferty** | Katalog `toomasz-money.oferty-kredytowe.pl`, progi `80/60/40`, świeżość, afiliacja | [`server/rssOfferLinker.ts`](server/rssOfferLinker.ts), [`server/offerDecision.ts`](server/offerDecision.ts), [`data/unified-offer-catalog.json`](data/unified-offer-catalog.json) |
| **04 · TTS, stocki i FFmpeg/ASS** | Lektor PL + cache audio, Pixabay/Pexels, bezkolizyjne napisy i `EndCard`, ZIP | [`server/videoAssembly.ts`](server/videoAssembly.ts), [`server/stockVideo.ts`](server/stockVideo.ts) |
| **05 · Bezpieczeństwo i eksport** | Logowanie operatora, API publishera, Supabase, Live WS | [`server/operatorAuth.ts`](server/operatorAuth.ts), [`server/liveSecurity.ts`](server/liveSecurity.ts), [`server/supabase.ts`](server/supabase.ts) |
| **06 · Interfejs (React)** | 3-kolumnowe studio, fakty RSS, podgląd 9:16 | [`src/App.tsx`](src/App.tsx), [`src/components/ScriptWorkbench.tsx`](src/components/ScriptWorkbench.tsx), [`src/components/StockProductionStudio.tsx`](src/components/StockProductionStudio.tsx) |
| **07 · Pełna kartoteka** | Wszystkie pliki, endpointy API, testy i ściąga „Gdzie szukać” | [`docs/KARTOTEKA.md`](docs/KARTOTEKA.md) |

## Przepływ pracy aplikacji

1. **Selekcja tematów (`NewsSidebar` + `/api/news`)**: pobieranie i filtrowanie wiadomości z Bankier.pl oraz polskich kanałów RSS (sito ESPI/EBI), wzbogacanie o lead i twarde liczby źródłowe.
2. **RSS-first i bramki źródeł (`server/editorialFacts.ts`)**: bez poprawnego `source_url` i faktów z artykułu produkcja jest zatrzymywana (Search Grounding wyłączone).
3. **Łączenie RSS z katalogiem ofert (`server/rssOfferLinker.ts`, `toomasz-money.oferty-kredytowe.pl`)**:
   - przypisanie `topic_tag` wyłącznie na podstawie faktów z RSS,
   - egzekwowanie progów dopasowania **80 / 60 / 40** oraz sprawdzanie świeżości (`freshnessGuard`): pewne i aktualne dopasowanie (`>= 80`) przechodzi automatycznie tylko do karty końcowej i metadanych; niepewne (`60–79`) wymaga ręcznego potwierdzenia albo spada na neutralny kalkulator/porównanie RF24,
   - oddzielenie `editorial_facts` od `commercial_block` z jawnym oznaczeniem afiliacji,
   - zapis powiązania (`source_url`, `offer_id`, `match_score`, `validation_status`) w `offer-link.json` i `publisher-meta.json` dla danego `jobId` (`GET /api/assembly/job/:jobId/offer-link`, `GET /api/offers/structured-catalog`, `POST /api/offers/link-rss`).
4. **Generowanie scenariuszy 9:16 (`ScriptWorkbench` + `/api/generate-script`)**: wieloscenowe skrypty w Gemini API (`@google/genai`) z rotacją kluczy, pakietem SEO/Social/Blog oraz zapytaniami stockowymi.
5. **Lektor PL i montaż wideo (`/api/tts/generate`, `/api/stock/auto-match-and-download`, `/api/assembly/render`)**:
   - synteza mowy One-Take (ElevenLabs jako priorytet, Gemini TTS jako fallback) z sanitizacją tekstu, fonetycznym odczytem `raport-finansowy24.pl` oraz cache/odzyskiwaniem audio per `jobId`,
   - pionowe klipy 1080×1920 z Pixabay/Pexels oraz eksport ZIP,
   - montaż FFmpeg z bezkolizyjną osią czasu napisów karaoke, paska `CtaBar` i końcowej karty `EndCard`.
6. **Eksport i integracje**: zapis na Google Drive, eksport do NotebookLM / PDF, API publishera (`/api/publisher/*`) i opcjonalna integracja Supabase.

## Uruchomienie i weryfikacja

- `npm run dev` — serwer deweloperski Express + Vite (`tsx server.ts`, port `3000`)
- `npm run lint` — sprawdzanie typów TypeScript (`tsc --noEmit`)
- `npm run build` — produkcyjny build klienta (`vite build`)
- `npm run check:bundle` — weryfikacja limitu `500 KiB` na pojedynczy chunk JS
- Najważniejsze testy regresyjne (pełna tabela i status CI w [`docs/KARTOTEKA.md`](docs/KARTOTEKA.md#08--testy-i-skrypty-weryfikacji)):
  - `npm run test:rss-offer-linker`
  - `npm run test:source-and-offer-gates`
  - `npm run test:tts-and-ass-timeline`
  - `npm run test:tts-protection`
  - `npm run test:karaoke-glow-border`
  - `npm run test:video-assembly-smoke`
  - `npm run test:editorial-etap3`
  - `npm run test:claim-validation`
  - `npm run test:offer-catalog`
  - `npm run test:editorial-freshness`
  - `npm run test:rss-grounding`

## Zmienne środowiskowe i pamięć robocza

Pełna lista nazw zmiennych znajduje się w [`.env.example`](.env.example) (wyłącznie po stronie serwera, bez `VITE_*`):
- **AI i media:** `GEMINI_API_KEY` (+ opcjonalnie `GEMINI_API_KEY_2`..`GEMINI_API_KEY_8`), `PIXABAY_API_KEY`, `PEXELS_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL_ID`.
- **Integracje i auth:** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `COMPARATOR_APP_URL`, `COMPARATOR_CATALOG_API_KEY`, `OPERATOR_USERNAME`, `OPERATOR_PASSWORD`, `PUBLISHER_API_KEY`, `GENERATOR_ASSEMBLY_EXPORT_KEY`, `ENABLE_LIVE_WS`.
- **Wdrożenie na Railway:** `railpack.json` doinstalowuje `ffmpeg` (`["...", "ffmpeg"]`). Cache audio TTS i wyniki zadań leżą lokalnie w `data/video-assembly/` — aby przeżywały restart kontenera, podepnij ten katalog jako trwały wolumen.

## Status dokumentacji i CI

- W [`.github/workflows/bundle-size.yml`](.github/workflows/bundle-size.yml) wpięto już `test:rss-offer-linker`, `test:export-hygiene`, `test:source-and-offer-gates`, `test:tts-and-ass-timeline`, `test:karaoke-glow-border` i `test:social-contribution-stock`.
- Eksport M2M (`server/exportHygiene.ts`, `/api/publisher/shorts`, ZIP) wymusza bramkę domenową `raport-finansowy24.pl`, flagi zgodności kanałów (`channelCompliance`, w tym ręczny przegląd na TikToku dla kreacji z domeną/afiliacją) oraz zapis metryk `renderDurationMs` i `ttsCharactersCount` per `jobId`.
