# Bankier Stock Studio 9:16

Full-stack studio produkcji pionowych filmów finansowych **9:16** (YouTube Shorts, TikTok, Instagram Reels) dla **raport-finansowy24.pl**.

## Przepływ pracy aplikacji

1. **Selekcja tematów (`NewsSidebar` + `/api/news`)**: automatyczne wyszukiwanie i filtrowanie wiadomości z Bankier.pl oraz polskich kanałów RSS (z odfiltrowaniem szumu ESPI/EBI), wzbogacanie o lead oraz wyodrębnianie twardych liczb.
2. **Dopasowanie ofert partnerskich (`OfferCatalogModal` + `/api/offers`)**: synchronizacja katalogu ofert, ranking tematyczny (`Best Match`) oraz śledzenie kliknięć, wyświetleń i użyć w skryptach.
3. **Generowanie scenariuszy 9:16 (`ScriptWorkbench` + `/api/generate-script`)**: wieloscenowe (4–8 scen) skrypty w Gemini API (`@google/genai`) z rotacją i failoverem puli kluczy, pakietem SEO/Social/Blog oraz zapytaniami stockowymi.
4. **Lektor PL i produkcja wideo (`/api/tts/generate`, `/api/stock/auto-match-and-download`, `/api/assembly/render`)**: synteza mowy One-Take (ElevenLabs jako priorytet z automatycznym fallbackiem do Gemini TTS), dobór pionowych klipów 1080×1920 z Pixabay i Pexels oraz dynamiczny montaż FFmpeg (`dynamic_finance_short`, podział na bity wizualne, napisy karaoke i karta końcowa).
5. **Eksport i konsultacja na żywo**: zapis na Google Drive, eksport do NotebookLM / Google Docs, generowanie PDF oraz asystent głosowy Gemini Live (`/live`).

## Uruchomienie i weryfikacja

- `npm run dev` — serwer deweloperski Express + Vite (`tsx server.ts`, port `3000`)
- `npm run lint` — sprawdzanie typów TypeScript (`tsc --noEmit`)
- `npm run build` — produkcyjny build klienta (`vite build`)
- `npm run check:bundle` — weryfikacja limitu `500 KiB` na pojedynczy chunk JS (CI workflow)

## Zmienne środowiskowe

Szczegóły w `.env.example` (przechowywane wyłącznie po stronie serwera):
- `GEMINI_API_KEY` (oraz opcjonalnie `GEMINI_API_KEY_2`..`GEMINI_API_KEY_5`)
- `PIXABAY_API_KEY`, `PEXELS_API_KEY`
- `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL_ID` (opcjonalny lektor PL)

## Priorytety dalszego rozwoju aplikacji

- **Optymalizacja paczki JS pod CI (`< 500 KiB` / chunk)**: wydzielenie ciężkich zależności (`recharts`, `jspdf`, `html2canvas`, główny chunk) przez `manualChunks` w `vite.config.ts`, aby `npm run check:bundle` przechodził na zielono.
- **Rozbudowa profili montażu wideo FFmpeg**: regulacja tempa cięć (beat duration), przejść oraz stylów napisów bezpośrednio z poziomu UI.
- **Konfiguracja lektora TTS**: wybór głosu ElevenLabs / Gemini i podgląd odsłuchu poszczególnych scen przed finalnym montażem.
- **Analityka skuteczności ofert i skryptów**: filtrowanie historii według CTR, formatu hooka i konwersji ofert partnerskich.
- **Testy niezawodności API i failoveru**: automatyczne testy regresyjne dla rotacji kluczy Gemini, scrapera leadów oraz kolejki renderowania.
