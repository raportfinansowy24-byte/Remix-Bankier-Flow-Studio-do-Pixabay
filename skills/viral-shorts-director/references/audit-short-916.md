# Audyt wzorcowy — short #916 „Zmiany w składkach ZUS 2027”

Plik: `short-916-zmiany-w-sk-adkach-zus-2027-kto-dost.mp4` — 1080×1920, 30 fps, 23,73 s, H.264 + AAC stereo. Transkrypcja lektora (liczby mówione słownie):

> „Stop! Zmiany w składkach w dwa tysiące dwudziestym siódmym roku. Pensja brutto bez zmian. Limit składek ZUS wzrośnie ponad trzysta tysięcy złotych. Wyższy próg wydłuży potrącanie. Brak obniżki podatku PIT. Nowe koszty pomniejszą zysk. Na koncie zostanie mniej. Policz straty na raportfinansowy24 kropka pl.”

Uwaga o repo: audyt dotyczy shorta wygenerowanego wcześniej (stary tor). W repo Remix pliki `public/assets/aistudio/short-916-*.mp4` to aktywne zasoby produkcyjne — nie usuwać ich jako scratch. Lekcje z audytu przełożono na warstwy Remix poniżej.

## Co działa

- Lektor: krótki, konkretny, liczby mówione poprawnie; napięcie budowane poprawnie (bez zmian → wyższy limit → brak obniżki PIT → mniej na koncie).
- Struktura: hook słowny („Stop!” + temat) i domknięcie CTA z brandową kartą na końcu.
- Środkowe ujęcia (dłonie z pieniędzmi, dokumenty, kalkulator, portfel) są tematycznie trafne.
- Format pionowy 9:16, napisy karaoke obecne.

## Wady blokujące (do naprawy w pipeline, nie w pliku) — mapowanie na Remix

1. **Pierwsze 3 sekundy: kotek na klawiaturze.** Obraz nie pokazuje osoby, której koszt dotyczy, ani czynności ze sceny. Przyczyny: brak detektora tematu ZUS/składek w doborze stocku + zapytanie sceny skierowało wyszukiwarkę w generyczne „home office keyboard”. Naprawa w Remix: detektor `isSocialContributionContext` z aliasami biznesowymi (`SOCIAL_CONTRIBUTION_FALLBACK_QUERIES`) w `server/stockVideo.ts`, blokada zwierząt w `isCandidateVisuallyBlocked`, reguła promptu Gemini dla zapytań payroll; brak zgodnego klipu → bezpieczny fallback finansowy albo blocker, nigdy przypadkowy stock. Test regresji: `scripts/test-social-contribution-stock.ts`.
2. **Napis karaoke przecięty czerwonym blokiem wyróżnienia** (m.in. „BRUTTO”, „PENSJA”, „LIMIT SKŁADEK ZUS”). Wyróżnik nachodzi na tekst — napis nieczytelny w kluczowych scenach. Uwaga z recenzji PR #23: zmiana `KaraokeGlow` na BorderStyle 3 **pogarsza** sprawę — render FFmpeg/libass pokazał wypełniony prostokąt nad aktywnym słowem. W Remix `KaraokeGlow` zostaje przy BorderStyle 1 (`server/videoAssembly.ts`), a przyczyn defektu szukać w tagach `\bord`/`\blur`/kolorach glow + obowiązkowa inspekcja klatki każdej sceny po renderze. Test regresji: `scripts/test-karaoke-glow-border.ts` (pilnuje wartości 1).
3. **Długość 23,7 s przy optymalnym ~20 s.** Akceptowalna wg kontraktu Remix (17–28 s), ale proof jest rozciągnięty; rytm viral wymaga zwartego dowodu. Naprawa: budżety `src/utils/scriptQa.ts` i `server/semanticLengthQa.ts` (cel ≤45 słów, twardy 52/395) oraz stałe 17/20/28 s w `server/videoAssembly.ts` — bez narzucania sztywnego 8×18 s trybom 4–5/6–8.
4. **Hook wizualny słaby mimo dobrego hooka słownego.** „Stop!” bez obrazu przedsiębiorcy/pensji nie zatrzymuje scrolla tak mocno jak kadr „twarz + dokument + liczba”. Naprawa: reguła pierwszej klatki (podmiot kosztu + liczba na napisie) w prompcie `server/gemini.ts` i bramka hooka w `evaluateRetentionQa`.

## Werdykt

Odcinek jest **dobry scenariuszowo, wadliwy wizualnie w hooku i napisach**. Naprawa „na zawsze” = 4 poprawki pipeline'u powyżej + testy regresji (`test-social-contribution-stock`, `test-karaoke-glow-border`, `test-retention-qa`). Po ich wdrożeniu ten sam artykuł powinien dać: scenę 1 z przedsiębiorcą przy kalkulatorze (albo kartę z progiem 300 tys.), czyste napisy i ~20 s. Szablon audytu: `scripts/audit_short.py` + lista klatek 1/s z planszą kontaktową.
