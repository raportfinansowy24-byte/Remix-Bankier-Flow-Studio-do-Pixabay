# Kartoteka repozytorium — Bankier Stock Studio 9:16

> Indeks szufladowy projektu: każda zakładka kieruje prosto do właściwego pliku bez przeszukiwania całego repozytorium.

## Szybka nawigacja (wyciągnij zakładkę)

| Zakładka | Czego szukasz? |
| --- | --- |
| [01 · Start i infrastruktura](#01--start-i-infrastruktura) | Konfiguracja, port 3000, Railway (`railpack.json`), CI GitHub Actions, `.env.example` |
| [02 · RSS, fakty i generowanie scenariusza](#02--rss-fakty-i-generowanie-scenariusza) | Pobieranie newsów, Gemini, rotacja kluczy, bramki faktów liczbowych i QA scen |
| [03 · Katalog ofert i linker RSS ↔ oferty](#03--katalog-ofert-i-linker-rss--oferty) | `toomasz-money.oferty-kredytowe.pl`, progi `80/60/40`, świeżość, `offer-link.json` |
| [04 · Stocki, TTS i montaż FFmpeg / ASS](#04--stocki-tts-i-montaż-ffmpeg--ass) | Pixabay/Pexels, ElevenLabs/Gemini TTS, cache audio, napisy karaoke, `CtaBar`/`EndCard`, ZIP |
| [05 · Bezpieczeństwo, auth i integracje](#05--bezpieczeństwo-auth-i-integracje) | Logowanie operatora, klucz export/publisher, Supabase, Live WS, Manus |
| [06 · Frontend (React + Vite)](#06--frontend-react--vite) | Panel 3-kolumnowy, typy współdzielone, komponenty UI, hooki i utilsy |
| [07 · Mapa endpointów API](#07--mapa-endpointów-api) | Wszystkie trasy HTTP z `server.ts` |
| [08 · Testy i skrypty weryfikacji](#08--testy-i-skrypty-weryfikacji) | Wszystkie skrypty z `scripts/` i status obecności w CI |
| [09 · Dokumentacja i dane trwałe/tymczasowe](#09--dokumentacja-i-dane-trwałetymczasowe) | `docs/`, `data/`, TTL cache i uwagi pod Railway Volume |
| [Szybka ściąga: „Gdzie szukać, gdy…”](#szybka-ściąga-gdzie-szukać-gdy) | Najczęstsze naprawy i zmiany w 10 sekund |

---

## 01 · Start i infrastruktura

- [`server.ts`](../server.ts) — główny punkt wejścia Express + middleware Vite (port `3000`, wszystkie endpointy `/api/*`).
- [`package.json`](../package.json) — zależności oraz skrypty `dev`, `build`, `start`, `lint`, `check:bundle`, `test:*`.
- [`railpack.json`](../railpack.json) — konfiguracja środowiska Railway (`deploy.aptPackages: ["...", "ffmpeg"]`).
- [`.github/workflows/bundle-size.yml`](../.github/workflows/bundle-size.yml) — CI na GitHubie (Bun, lint, testy z FFmpeg, build, sprawdzenie rozmiaru bundla).
- [`.env.example`](../.env.example) — wzorzec zmiennych środowiskowych (tylko nazwy, bez sekretów).
- [`vite.config.ts`](../vite.config.ts) — konfiguracja buildu Vite i chunków JS.
- [`tsconfig.json`](../tsconfig.json) — konfiguracja TypeScript.
- [`index.html`](../index.html) / [`metadata.json`](../metadata.json) — wejście HTML oraz metadane aplikacji.

## 02 · RSS, fakty i generowanie scenariusza

- [`server/bankier.ts`](../server/bankier.ts) — pobieranie, filtrowanie (sito ESPI/EBI) i wzbogacanie wiadomości z RSS.
- [`server/editorialFacts.ts`](../server/editorialFacts.ts) — budowanie ustrukturyzowanych faktów z RSS (`buildStructuredNewsFacts`) i walidacja `source_url`.
- [`server/gemini.ts`](../server/gemini.ts) — generowanie scenariusza 9:16, pakietu Social/SEO/Blog, rotacja puli kluczy Gemini (`useSearchGrounding: false`).
- [`server/geminiDiagnostics.ts`](../server/geminiDiagnostics.ts) — diagnostyka limitów i zdrowia puli kluczy Gemini.
- [`server/generatorQa.ts`](../server/generatorQa.ts) — reguły jakości scenariusza i retencji.
- [`server/sceneQaNormalization.ts`](../server/sceneQaNormalization.ts) — normalizacja scen po QA.
- [`server/semanticLengthQa.ts`](../server/semanticLengthQa.ts) — kontrola długości tekstu pod czas filmu.
- [`server/financialCalculator.ts`](../server/financialCalculator.ts) — definicje i mapowanie kalkulatorów `raport-finansowy24.pl`.

## 03 · Katalog ofert i linker RSS ↔ oferty

- [`data/unified-offer-catalog.json`](../data/unified-offer-catalog.json) — główny ustrukturyzowany katalog ofert (130 pozycji; plik chroniony).
- [`data/affiliate-ctr.json`](../data/affiliate-ctr.json) — lokalny licznik zdarzeń CTR i użyć ofert (plik chroniony).
- [`server/offers.ts`](../server/offers.ts) — synchronizacja katalogu `toomasz-money.oferty-kredytowe.pl` (`PORTAL_BASE_URL`), daty ważności `validUntil`.
- [`server/comparator.ts`](../server/comparator.ts) — integracja z kontekstem i kategoriami porównywarki RF24.
- [`server/freshnessGuard.ts`](../server/freshnessGuard.ts) — weryfikacja świeżości i kompletności oferty (`fresh` / `expired` / `source_unavailable` / `unverified_network`).
- [`server/offerDecision.ts`](../server/offerDecision.ts) — silnik decyzji ofertowej i progi jakości: `PRODUCT_CARD_THRESHOLD = 80`, `CONDITIONAL_PRODUCT_CARD_THRESHOLD = 60`, `CATEGORY_CARD_THRESHOLD = 40`.
- [`server/rssOfferLinker.ts`](../server/rssOfferLinker.ts) — linker faktów RSS ↔ katalog ofert:
  - przypisuje `topic_tag` wyłącznie z faktów RSS (krótkie słowa typu `oc`/`ac` dopasowywane po granicach wyrazów),
  - oddziela `editorial_facts` od `commercial_block` (`placement: 'end_card_and_metadata_only'` + jawne `affiliate_disclosure`),
  - wymusza potwierdzenie człowieka dla zakresu `60–79` lub spadek na kalkulator RF24,
  - zapisuje i odczytuje `offer-link.json` oraz metadane (`source_url`, `offer_id`, `match_score`, `validation_status`) w `publisher-meta.json`.

## 04 · Stocki, TTS i montaż FFmpeg / ASS

- [`server/stockVideo.ts`](../server/stockVideo.ts) — dobór pionowych klipów 1080×1920 z Pixabay i Pexels, walidacja jakości, paczka ZIP (`createStockBundleZip`).
- [`server/videoAssembly.ts`](../server/videoAssembly.ts) — cały łańcuch montażu:
  - TTS (ElevenLabs priorytet + fallback Gemini TTS), sanitizacja tekstu i fonetyka domeny `raport-finansowy24.pl`,
  - cache audio per-job (`data/video-assembly/<jobId>/`, TTL `24h` dla płatnego TTS / `6h` dla pozostałych) oraz cache po treści (`tts-audio-cache/`, TTL `14 dni`),
  - odzyskiwanie WAV przez `recoverValidTtsResultFromJobDir`,
  - bezkolizyjna oś czasu napisów ASS (`enforceNonOverlappingAssLane`, `bodyHardCapCs = endCardStartCs - 4`, `computeMergedEndCardWindow`),
  - karty `CtaBar` i `EndCard` (tylko na ostatnim klipie),
  - metadane wydawcy (`PublisherContextMeta` / `publisher-meta.json`) i czyszczenie wygasłych sesji.
- [`server/media.ts`](../server/media.ts) — wyszukiwanie i proxy zasobów medialnych.
- [`server/renderDrain.ts`](../server/renderDrain.ts) — bezpieczne wygaszanie kolejki renderów przy restarcie/wdrożeniu.

## 05 · Bezpieczeństwo, auth i integracje

- [`server/operatorAuth.ts`](../server/operatorAuth.ts) — logowanie operatora (cookie sesyjne) oraz autoryzacja eksportów maszynowych (`GENERATOR_ASSEMBLY_EXPORT_KEY`, `PUBLISHER_API_KEY`).
- [`server/exportHygiene.ts`](../server/exportHygiene.ts) — bramka linków M2M (`raport-finansowy24.pl` jako domyślna, `toomasz-money.oferty-kredytowe.pl` tylko dla `approved_auto` z afiliacją), sanitizacja URL w `pinnedComment` i flagi zgodności kanałów (`channelCompliance`, blokada auto-publikacji TikTok przy domenie/CTA).
- [`server/liveSecurity.ts`](../server/liveSecurity.ts) — zabezpieczenia / kill-switch dla asystenta głosowego `/live` (`ENABLE_LIVE_WS`).
- [`server/supabase.ts`](../server/supabase.ts) — zapis `short_jobs`, wyników pipeline i diagnostyki Gemini do Supabase (gdy skonfigurowane env).
- [`server/manus.ts`](../server/manus.ts) — opcjonalna integracja zadań Manus.

## 06 · Frontend (React + Vite)

### Rdzeń
- [`src/App.tsx`](../src/App.tsx) — główny układ 3-kolumnowy, orkiestracja stanu i wywołań `/api/*` (przekazuje `offerLink` w `publisherContext`).
- [`src/types.ts`](../src/types.ts) — współdzielone typy TS (m.in. `GeneratedScript`, `OfferDecisionSnapshot`, `StructuredOfferSnapshot`, `NewsFactItem`, `RssOfferLinkRecord`, `AssembledVideoResult`).
- [`src/main.tsx`](../src/main.tsx) / [`src/index.css`](../src/index.css) — start aplikacji i globalny Tailwind CSS.

### Komponenty (`src/components/`)
- [`NewsSidebar.tsx`](../src/components/NewsSidebar.tsx) — lista i filtrowanie artykułów RSS.
- [`ScriptWorkbench.tsx`](../src/components/ScriptWorkbench.tsx) — środkowy panel artykułu, faktów źródłowych i edycji scenariusza.
- [`StockProductionStudio.tsx`](../src/components/StockProductionStudio.tsx) — dobór stocków, TTS, montaż MP4 i podgląd 9:16.
- [`VisualAssetsPanel.tsx`](../src/components/VisualAssetsPanel.tsx) — zarządzanie zasobami wizualnymi i klipami.
- [`OfferCatalogModal.tsx`](../src/components/OfferCatalogModal.tsx) — przegląd i ręczny wybór ofert z katalogu.
- [`OfferCtrChart.tsx`](../src/components/OfferCtrChart.tsx) — wykres CTR ofert.
- [`MobileFlowPreview.tsx`](../src/components/MobileFlowPreview.tsx) — podgląd pionowy 9:16.
- [`GeminiQuotaIndicator.tsx`](../src/components/GeminiQuotaIndicator.tsx) — status limitów puli kluczy Gemini.
- [`LiveVoiceDrawer.tsx`](../src/components/LiveVoiceDrawer.tsx) — szuflada Gemini Live.
- [`ManusAssistantDrawer.tsx`](../src/components/ManusAssistantDrawer.tsx) — szuflada zadań Manus.
- [`OperatorLoginScreen.tsx`](../src/components/OperatorLoginScreen.tsx) — ekran logowania operatora.
- [`GoogleSignInButton.tsx`](../src/components/GoogleSignInButton.tsx) / [`PWAInstallButton.tsx`](../src/components/PWAInstallButton.tsx) / [`ErrorBoundary.tsx`](../src/components/ErrorBoundary.tsx).

### Hooki i narzędzia (`src/hooks/`, `src/utils/`)
- [`usePWAInstall.ts`](../src/hooks/usePWAInstall.ts) — obsługa instalacji PWA.
- [`apiFetch.ts`](../src/utils/apiFetch.ts) / [`auth.ts`](../src/utils/auth.ts) — komunikacja z API i auth po stronie klienta.
- [`claimValidator.ts`](../src/utils/claimValidator.ts) / [`numericClaims.ts`](../src/utils/numericClaims.ts) / [`scriptQa.ts`](../src/utils/scriptQa.ts) — walidacja liczb, twierdzeń i jakości tekstu.
- [`offerBestMatch.ts`](../src/utils/offerBestMatch.ts) / [`financialCalculatorMath.ts`](../src/utils/financialCalculatorMath.ts) — ranking ofert i obliczenia kalkulatorów.
- [`captionStyle.ts`](../src/utils/captionStyle.ts) — style napisów.
- [`drive.ts`](../src/utils/drive.ts) / [`notebooklm.ts`](../src/utils/notebooklm.ts) / [`pdfExport.ts`](../src/utils/pdfExport.ts) / [`blobDownload.ts`](../src/utils/blobDownload.ts) / [`lazyWithRetry.ts`](../src/utils/lazyWithRetry.ts).

## 07 · Mapa endpointów API

| Obszar | Endpointy w [`server.ts`](../server.ts) |
| --- | --- |
| Zdrowie i status | `GET /health`, `GET /api/health`, `GET /api/supabase/status`, `GET /api/comparator/status`, `GET /api/comparator/context` |
| Gemini i limity | `GET /api/quota-status`, `GET /api/quota-status/diagnostics`, `GET /api/quota-status/history`, `POST /api/quota-status/probe` |
| Newsy i RSS | `GET /api/news`, `POST /api/news/search`, `POST /api/news/enrich` |
| Oferty i linker RSS | `GET /api/offers`, `POST /api/offers/sync`, `POST /api/offers/match-preview`, `POST /api/offers/freshness-check`, `POST /api/offers/snapshot-resolve`, `GET /api/offers/unified-catalog`, `GET /api/offers/structured-catalog`, `POST /api/offers/link-rss`, `GET /api/offers/conversion-report`, `POST /api/offers/custom`, `DELETE /api/offers/custom/:id`, `POST /api/offers/:id/track` |
| Scenariusz i media | `POST /api/generate-script`, `POST /api/media/discover`, `GET /api/media/proxy` |
| TTS, stocki i render | `POST /api/tts/generate`, `POST /api/stock/auto-match-and-download`, `GET /api/stock/download-bundle/:jobId`, `POST /api/assembly/render` |
| Wyniki zadania (`jobId`) | `GET /api/assembly/job/:jobId`, `GET /api/assembly/job/:jobId/offer-link`, `GET /api/assembly/job/:jobId/social-meta`, `GET /api/assembly/files/:jobId/:filename`, `POST /api/assembly/job/:jobId/drive-link` |
| Publisher / eksport zewnętrzny | `GET /api/publisher/status`, `GET /api/publisher/shorts`, `GET /api/publisher/shorts/:jobId/download`, `POST /api/publisher/shorts/:jobId/ack` |
| Dodatkowe | `GET /api/live/status`, `POST /api/live/token`, `GET /api/manus/status`, `POST /api/manus/task`, `GET /api/manus/task/:taskId`, `POST /api/manus/task/:taskId/message`, `POST /api/notebooklm/export` |

## 08 · Testy i skrypty weryfikacji

| Komenda (`package.json`) | Plik | W CI (`.github/workflows/bundle-size.yml`) |
| --- | --- | --- |
| `npm run lint` | `tsc --noEmit` | Tak |
| `npm run check:bundle` | [`scripts/check-bundle-size.mjs`](../scripts/check-bundle-size.mjs) | Tak |
| `npm run test:news-sieve` | [`scripts/test-news-sieve.ts`](../scripts/test-news-sieve.ts) | Tak |
| `npm run test:rss-grounding` | [`scripts/test-rss-grounding.ts`](../scripts/test-rss-grounding.ts) | Tak |
| `npm run test:retention-qa` | [`scripts/test-retention-qa.ts`](../scripts/test-retention-qa.ts) | Tak |
| `npm run test:supabase-config` | [`scripts/test-supabase-config.ts`](../scripts/test-supabase-config.ts) | Tak |
| `npm run test:gemini-throttle` | [`scripts/test-gemini-throttle.ts`](../scripts/test-gemini-throttle.ts) | Tak |
| `npm run test:gemini-quota` | [`scripts/test-gemini-quota.ts`](../scripts/test-gemini-quota.ts) | Tak |
| `npm run test:video-assembly-smoke` | [`scripts/test-video-assembly-smoke.ts`](../scripts/test-video-assembly-smoke.ts) | Tak |
| `npm run test:tts-protection` | [`scripts/test-tts-protection.ts`](../scripts/test-tts-protection.ts) | Tak |
| `npm run test:offer-catalog` | [`scripts/test-offer-catalog-matching.ts`](../scripts/test-offer-catalog-matching.ts) | Tak |
| `npm run test:editorial-freshness` | [`scripts/test-editorial-calculator-freshness.ts`](../scripts/test-editorial-calculator-freshness.ts) | Tak |
| `npm run test:claim-validation` | [`scripts/test-claim-validation.ts`](../scripts/test-claim-validation.ts) | Tak |
| `npm run test:editorial-etap3` | [`scripts/test-editorial-etap3-backend.ts`](../scripts/test-editorial-etap3-backend.ts) | Tak |
| `npm run test:etap3-security` | [`scripts/test-etap3-security-and-cache.ts`](../scripts/test-etap3-security-and-cache.ts) | Tak |
| `npm run test:operator-auth` | [`scripts/test-operator-auth.ts`](../scripts/test-operator-auth.ts) | Tak |
| `npm run test:render-drain` | [`scripts/test-render-drain.ts`](../scripts/test-render-drain.ts) | Tak |
| `npm run test:rss-offer-linker` | [`scripts/test-rss-offer-linker.ts`](../scripts/test-rss-offer-linker.ts) | Tak |
| `npm run test:export-hygiene` | [`scripts/test-export-hygiene.ts`](../scripts/test-export-hygiene.ts) | Tak |
| `npm run test:source-and-offer-gates` | [`scripts/test-source-and-offer-gates.ts`](../scripts/test-source-and-offer-gates.ts) | Tak |
| `npm run test:tts-and-ass-timeline` | [`scripts/test-tts-and-ass-timeline.ts`](../scripts/test-tts-and-ass-timeline.ts) | Tak |
| `npm run test:karaoke-glow-border` | [`scripts/test-karaoke-glow-border.ts`](../scripts/test-karaoke-glow-border.ts) | Tak |
| `npm run test:social-contribution-stock` | [`scripts/test-social-contribution-stock.ts`](../scripts/test-social-contribution-stock.ts) | Tak |
| `npm run test:assembly-cleanup` | [`scripts/test-assembly-cleanup.ts`](../scripts/test-assembly-cleanup.ts) | Lokalnie |
| `npm run test:gemini-rotation-audit` | [`scripts/test-gemini-rotation-audit.ts`](../scripts/test-gemini-rotation-audit.ts) | Lokalnie |
| `npm run test:gemini-diagnostics` | [`scripts/test-gemini-diagnostics.ts`](../scripts/test-gemini-diagnostics.ts) | Lokalnie |
| `npm run check:gemini-keys` | [`scripts/check-gemini-keys.ts`](../scripts/check-gemini-keys.ts) | Ręczny skrypt |

## 09 · Dokumentacja i dane trwałe/tymczasowe

- [`docs/GEMINI_PROJECT_AWARE_ROTATION.md`](GEMINI_PROJECT_AWARE_ROTATION.md) — opis rotacji puli kluczy Gemini.
- [`docs/SOCIAL-VIDEO-AND-SHORTS-QA.md`](SOCIAL-VIDEO-AND-SHORTS-QA.md) — wymagania QA dla pionowych filmów 9:16.
- [`docs/supabase-gemini-diagnostics.sql`](supabase-gemini-diagnostics.sql) — schemat SQL diagnostyki Gemini w Supabase.
- `data/video-assembly/` — lokalny dysk roboczy (na Railway wymaga trwałego wolumenu, jeśli cache TTS i wyniki mają przeżyć restart kontenera):
  - `<jobId>/tts-meta.json`, `tts-full-(cached-)?*.wav`, `tts-clip-*-*.wav`, `offer-link.json`, `publisher-meta.json` (TTL: `24h` płatny TTS / `6h` inne sesje),
  - `tts-audio-cache/<cacheKey>/` (TTL: `14 dni`),
  - `offer-media-cache/` (TTL: `14 dni`).

---

## Szybka ściąga: „Gdzie szukać, gdy…”

- **Lektor źle czyta domenę lub kwoty** → [`server/videoAssembly.ts`](../server/videoAssembly.ts) (sanitizacja pre-TTS i fonetyka `raport-finansowy24.pl`).
- **Płatny TTS generuje się drugi raz dla tego samego `jobId`** → [`server/videoAssembly.ts`](../server/videoAssembly.ts) (`recoverValidTtsResultFromJobDir`, `TTS_CONTENT_CACHE_DIR`) oraz sprawdzenie, czy `data/video-assembly` jest podpięty jako wolumen na Railway.
- **Napisy karaoke nachodzą na `CtaBar` albo `EndCard`** → [`server/videoAssembly.ts`](../server/videoAssembly.ts) (`enforceNonOverlappingAssLane`, `bodyHardCapCs`, `computeMergedEndCardWindow`).
- **Klipy stockowe 9:16 lub ZIP nie zawierają audio** → [`server/stockVideo.ts`](../server/stockVideo.ts) (`createStockBundleZip`).
- **Artykuł RSS dostaje złą kategorię lub niepewną ofertę** → [`server/rssOfferLinker.ts`](../server/rssOfferLinker.ts) (`assignTopicTagFromEditorialFacts`) i [`server/offerDecision.ts`](../server/offerDecision.ts) (progi `80 / 60 / 40`).
- **Środkowa kolumna UI ściska fakty w wąski pasek** → [`src/components/ScriptWorkbench.tsx`](../src/components/ScriptWorkbench.tsx) i [`src/App.tsx`](../src/App.tsx).
- **Brakuje `ffmpeg` na wdrożeniu Railway** → [`railpack.json`](../railpack.json) (`["...", "ffmpeg"]`).
