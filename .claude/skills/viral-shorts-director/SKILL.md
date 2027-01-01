---
name: viral-shorts-director
description: "Buduje i naprawia na stałe pipeline krótkich pionowych filmów finansowych (9:16, TikTok/YouTube Shorts/Reels) w repozytorium Remix-Bankier-Flow-Studio-do-Pixabay: hook i retencja, storyboard 4–8 scen / 17–28 s, reżyseria kamery i światła, dobór stocku Pixabay/Pexels, polski lektor, napisy karaoke ASS i bramki QA. Używaj zawsze, gdy tworzysz, poprawiasz lub diagnozujesz shorta finansowego albo zmieniasz kod generujący shorty w tym repozytorium."
---

# Viral Shorts Director — Remix-Bankier-Flow-Studio-do-Pixabay

## Zakres i zasada nadrzędna

Ta umiejętność poprawia **cały pipeline produkcyjny**, nie pojedynczy odcinek. Gdy naprawiasz wadę widoczną w jednym shortcie, napraw jej przyczynę w kodzie/prompcie współdzielonym przez wszystkie odcinki. Nie wolno ręcznie „przerabiać” jednego MP4 i zostawiać reszty bez zmian, chyba że użytkownik wyraźnie prosi wyłącznie o ten plik.

Źródła prawdy w tym repozytorium (czytaj przed zmianą):
- `docs/SOCIAL-VIDEO-AND-SHORTS-QA.md` — kontrakt: tryby 4–5, 6–8 i auto scen (domyślnie 8), długość 17–28 s, optymalnie ~20 s z kartą końcową. **Nie narzucaj sztywnego kontraktu 8 scen / 18 s**, jeśli projekt używa innego zatwierdzonego trybu.
- `server/gemini.ts` — `VIRAL_STRATEGY_INSTRUCTIONS` (prompt viralowy) i `transformNewsToScript` (generowanie scenariusza, `stockSearchQueries`, rozdzielenie danych news/offer/calculation/editorial, fact IDs, sceny proof).
- `server/stockVideo.ts` — wyszukiwanie, filtrowanie i ranking stocku Pixabay/Pexels (`HARD_BLOCKED_VISUAL_TERMS`, `SAFE_FINANCE_FALLBACK_QUERIES`, `SOCIAL_CONTRIBUTION_FALLBACK_QUERIES`, `isCandidateVisuallyBlocked`, `isSocialContributionContext`).
- `server/videoAssembly.ts` — TTS, montaż FFmpeg, napisy ASS karaoke (`buildAssSubtitlesContent`), karta końcowa CTA; stałe `MIN_SHORT_DURATION_SEC=17`, `OPTIMAL_SHORT_DURATION_SEC=20`, `MAX_SHORT_DURATION_SEC=28`.
- `src/utils/scriptQa.ts` — QA hooka (≤14 słów, konkretna stawka/liczba/konsekwencja), budżetów (cel 45, twardy max 52 słowa / 395 znaków), CTA i powtórzeń (`evaluateRetentionQa`, `evaluatePreRenderQa`).
- `server/semanticLengthQa.ts` — budżety słów i naprawy długości narracji.
- `server/sceneQaNormalization.ts` — normalizacja/promocja scen proof z faktów.

## Niezmienny kontrakt produkcji (Remix)

- Format: pion 9:16, master 1080×1920; stock Full HD portrait (`isStrictFullHdPortrait`), unikalne klipy w filmie.
- Długość: twardy przedział 17–28 s, optymalnie ~20 s z kartą końcową (`server/videoAssembly.ts`). Lektor optymalnie 36–44 słów, cel ≤45, twardy limit 52 słowa / ~395 znaków (`src/utils/scriptQa.ts`).
- Liczba scen wg trybu projektu: 4–5, 6–8 albo auto (domyślnie 8). Nie wymuszaj 8 scen na trybach 4–5/6–8.
- Hook ≤14 słów i zawiera konkretną stawkę, liczbę albo konsekwencję; działa bez dźwięku w pierwszej klatce.
- Każda scena: unikalne zapytanie stockowe (`stockSearchQueries.specific/metaphor/broad/polishQuery`), osobny tekst lektora (bez powtórek), napisy zgodne z lektorem. Sceny środkowe wnoszą nowy fakt/dowód/mikro-payoff, ostatnia scena `payoff_cta` prowadzi do `raport-finansowy24.pl`.
- Bezpieczeństwo finansowe: zero wymyślonych kwot, procentów, promocji i gwarancji zysku. Hook i liczby muszą mieć dowód w źródle (Bankier.pl / dane ZUS / komunikat). Brak dowodu = blokada QA, nie fantazja.

## Przepływ pracy (obowiązkowa kolejność)

### 1. Fakty przed kreatywą
Wyodrębnij z artykułu: tytuł, podsumowanie, liczby z jednostkami i kierunkiem zmiany, podmioty, datę obowiązywania. W Remix generacja rozdziela dane `news`, `offer`, `calculation`, `editorial` oraz fact IDs i sceny proof (`server/gemini.ts`, `server/sceneQaNormalization.ts`). Hook, plansze i zapytania wizualne wolno budować **wyłącznie** na tych faktach. Jeśli artykuł nie zawiera żadnej potwierdzonej liczby, short nie przechodzi bramki — wróć do wyboru artykułu, nie zmyślaj.

### 2. Hook (pierwsze ~2 s) — zatrzymanie scrolla
Hook to jedno zdanie ≤14 słów z konkretem: kwota, procent, próg, liczba osób lub termin. Pierwsza klatka musi sama w sobie nieść sens bez dźwięku: duży napis z liczbą + obraz, który w <1 s mówi, kogo to dotyczy. Nigdy nie zaczynaj od marki, logo, przywitania ani atmosferycznego ujęcia bez informacji. Bramka: `evaluateRetentionQa` w `src/utils/scriptQa.ts` blokuje brak hooka, hook bez konkretnej stawki, zły tag hooka/formatu wideo, gołe liczby i słabe CTA.

Wzorce (zastąp liczbę faktem ze źródła):
- Kontrast: „Indeks rośnie, ale {podmiot} traci {x}%.”
- Ostrzeżenie: „Stop: {podmiot} traci {x}% — sprawdź dlaczego.”
- Koszt osobisty: „Ta zmiana zostawi Ci {kwotę} mniej. Policz, zanim zapłacisz.” (tylko gdy kwota jest w źródle lub wynika z jawnie pokazanego przeliczenia)
- Lista: „Top 3: {podmiot} traci {x}%.”

### 3. Storyboard — jedna informacja na scenę
Zachowaj sekwencję `hook → kontekst → dowód → kontrast → znaczenie → wniosek → payoff_cta` w liczbie scen właściwej dla trybu projektu. Każda scena wnosi nowy fakt lub krok; usuń powtórki lektora i zapytań. Tekst lektora trzymaj w budżetach `scriptQa.ts`/`semanticLengthQa.ts` (cel ≤45, max 52 słowa). Ostatnie zdanie przed CTA domyka pętlę i prowadzi do CTA; domena `raport-finansowy24.pl` pojawia się dopiero w scenie `payoff_cta` i karcie końcowej.

### 4. Reżyseria wizualna — rozdziel trzy pola (nie mieszaj ich)
Dla scen stockowych trzymaj twardy podział:
- `stockSearchQueries` (`specific`/`metaphor`/`broad`/`polishQuery`): **krótkie, literalne zapytanie EN** widzialnego podmiotu + czynności + miejsca/obiektu. Zero kamery, obiektywów, emocji abstrakcyjnych, liczb i faktów niewidocznych w klatce. Przykład: `entrepreneur calculating social insurance payment at desk with calculator` — nie: `stressful cinematic`.
- `visualCriteriaPl`: kryteria kadru po polsku (plan, osoba, czynność, realia PL) — wskazówka reżyserska dla doboru i QA, nie zapytanie wyszukiwarki.
- `negativeExclusions`: 3–4 wykluczenia pod temat sceny + blokady formularzy USA (IRS 1040/W-2), obcych walut, kiczu, ekranów z angielskim tekstem. Nie wpisuj cech osób jako wykluczeń.

Mapowanie intencji → kadr/ruch/światło (z umiejętności muapi-cinema-director):
| Intencja | Kadr | Ruch kamery | Światło |
|---|---|---|---|
| Heroic Reveal / hook | Low angle, wide | Crane up / orbit | Rim light, high contrast |
| Tense / koszt, strata | Dutch angle | Handheld, lekki shake | Low key, harsh shadows |
| Introspekcja / wniosek | Close-up | Slow push in | Rembrandt / window light |
| Skala problemu | Extreme wide | Drone flyover (jako intent storyboardu) | Golden hour, volumetric |
| Melancholia / konsekwencja | Profile / medium | Slow pull out | Blue hour, desaturated |

Kierunek kamery jest wskazówką storyboardową — nie twierdź, że stock zawiera dokładnie ten ruch.

### 5. Dobór stocku — semantyka sceny, nie kategoria artykułu
- Buduj zapytania z **konkretnej wypowiedzi sceny**: `specific` → `metaphor` → `broad` → `polishQuery`, potem bezpieczne fallbacki finansowe per rola (`SAFE_FINANCE_FALLBACK_QUERIES` w `server/stockVideo.ts`). Nigdy nie wstrzykuj tematu całego artykułu do każdej sceny.
- Pixabay pierwszy, Pexels jako fallback; trzymaj Full HD portrait 1080×1920 (`isStrictFullHdPortrait`) i unikalne klipy w filmie.
- Odrzucaj: duplikaty w filmie, klipy niezgodne z wypowiedzią (zwierzęta, sport, gotowanie, medycyna, plaża itd. — `HARD_BLOCKED_VISUAL_TERMS` + guardrails w `isCandidateVisuallyBlocked`), klipy z obcymi logo/napisami konkurencji, klipy poziome wymuszane do pionu z utratą sensu.
- **Twarda reguła anty-kotek:** obraz ma pokazywać podmiot/czynność nazwaną w `stockSearchQueries.specific`. Jeśli resolver nie znajdzie zgodnego klipu, użyj bezpiecznych fallbacków finansowych albo zablokuj scenę i napraw zapytanie — nigdy nie akceptuj przypadkowego, „ładnego” stocku ani generycznego popularnego fallbacku bez kontekstu finansowego.
- Dla tematów emerytalno-składowych (ZUS, składki, PIT, etat/przedsiębiorca) używaj aliasów biznesowych, np. `payroll costs calculator desk`, `tax documents calculator close up`, `small business owner reviewing expenses`, `employee payslip close up`. W Remix detektor `isSocialContributionContext` promuje `SOCIAL_CONTRIBUTION_FALLBACK_QUERIES` przed fallbackami per rola, a koty/psy w scenie ZUS blokuje `isCandidateVisuallyBlocked`. Przy ZUS/emeryturach prompt Gemini każe pokazywać starszą osobę, dokument świadczenia, przelew lub wykres — nigdy kluczy ani domów.

### 6. Lektor — polska wymowa liczb
- Liczby, kwoty, procenty i daty zapisuj w formie mówionej po polsku w tekście lektora (np. „ponad trzysta tysięcy złotych”, „dwa tysiące dwudziesty siódmy”), tak by TTS nie czytał ich jako ciągu cyfr. Napisy mogą pokazywać cyfry — rozdzielaj tekst mówiony od tekstu wyświetlanego (`normalizeVoiceoverForKaraokeDisplay` w `scriptQa.ts`).
- Jedna spójna narracja na cały short; pauzy buduj interpunkcją. Nie zmieniaj prędkości głosu per scena, by maskować złe dopasowanie czasu — skracaj tekst w budżetach QA. Całkowity czas musi zostać w 17–28 s bez cięcia mowy.
- Hook mów także jako napis od pierwszej klatki — odbiorca bez dźwięku musi zrozumieć tezę w ~2 s.

### 7. Napisy karaoke ASS i plansze
- Napisy słowo-po-słowie zgodne z lektorem, krótkie, czytelne na telefonie (Anton wg `src/utils/captionStyle.ts`: `white_red`, `red_karaoke`, `neutral`), maks. 2 linie, z wyróżnieniem liczb i kluczowych słów. Render w `buildAssSubtitlesContent` (`server/videoAssembly.ts`).
- Warstwa poświaty `KaraokeGlow` **musi zostać przy BorderStyle 1**. Próba „naprawy” do BorderStyle 3 została cofnięta po renderze FFmpeg/libass: BorderStyle 3 maluje wypełniony prostokąt za glifami, czyli solidny blok nad aktywnym słowem (recenzja Codex, PR #23). Nie zmieniaj tej wartości bez renderu porównawczego. Napis nigdy nie może być zasłonięty przez element graficzny ani przecięty blokiem — to blocker renderu (sprawdź klatkę z każdej sceny po renderze; test `scripts/test-karaoke-glow-border.ts` pilnuje wartości 1).
- `SceneHeadline` i `SourceLabel` (np. „Źródło: Bankier.pl / dane ZUS”) używają BorderStyle 3 **świadomie** — tam prostokątne tło jest zamierzonym elementem planszy, w przeciwieństwie do warstwy glow. Highlight boards tylko z potwierdzonymi liczbami z artykułu.

### 8. Muzyka i dźwięk
Muzyka pod lektorem, nigdy ponad głosem. Dobieraj napięcie wg tematu: `urgent_tension` (spadki/kryzys/koszty), `bullish_growth` (wzrosty/zyski), `analytical_neutral` (decyzje, dane makro). Cisza przy wniosku bywa lepsza niż dodatkowy efekt.

### 9. Bramki jakości — blokuj, nie publikuj „prawie dobrego”
Kolejność: QA scenariusza (`evaluateRetentionQa`, `evaluatePreRenderQa` w `src/utils/scriptQa.ts`; `server/semanticLengthQa.ts`) → dobór stocku z blokadami semantycznymi (`server/stockVideo.ts`) → jeden render (`server/videoAssembly.ts`) → QA techniczne MP4 (17–28 s, 9:16) → inspekcja klatek z każdej sceny (napisy czytelne, obraz zgodny z lektorem). Brak oceny = raport „nie wykonano analizy”, nigdy „zaliczono”. Blockery: brak faktów, hook bez liczby/stawki, duplikat klipu, mismatch obrazu z lektorem (np. zwierzę w scenie ZUS), nieczytelny/zasłonięty napis, brak CTA do `raport-finansowy24.pl`, długość poza 17–28 s.

### 10. Telemetria i uczenie
Zapisuj per publikacja i platforma osobno: retencję 1 s i 3 s, średni czas oglądania, completion, komentarze/udostępnienia/zapisy na 1000 wyświetleń, CTR do strony. Cele diagnostyczne: retencja 3 s ≥60%, komentarze ≥5/1000. Testuj jedną zmienną naraz (najpierw hook), porównuj tylko porównywalne materiały. Nie ogłaszaj „virala” po jednym odcinku ani z próby <5 publikacji na platformę.

## Generacja AI wideo (opcjonalnie, gdy stock nie wystarcza)
Gdy żadne stockowe ujęcie nie pasuje do sceny, wolno wygenerować klip AI zamiast słabego stocku — nigdy odwrotnie. Prompt buduj formułą reżyserską: `[plan] + [podmiot/czynność] + [środowisko] + [światło] + [ruch kamery] + [optyka]`, w języku angielskim, pion 9:16, bez tekstu w obrazie (napisy dokłada renderer). Model dobieraj do zadania: Veo — wolne, estetyczne kadry; Kling — złożony ruch postaci/fizyka; Luma/Seedance — szybka akcja. Jedna scena = jeden spójny ruch kamery; unikaj transformacji postaci w jednym ujęciu. Szczegóły: `references/cinema-recipes.md` w tej umiejętności.

## Antywzorce (natychmiast odrzucaj)
- Hook bez liczby / bez osoby, której koszt dotyczy / zaczynający się od marki.
- `stockSearchQueries.specific` z kamerą, emocją lub „cinematic 8k”.
- Stock o zwierzęciu, sporcie lub jedzeniu w scenie o składkach/podatkach/kredycie.
- Plansza/napis z liczbą spoza artykułu; CTA stockowe zamiast sceny `payoff_cta` i karty końcowej.
- Napis karaoke zasłonięty, ucięty lub niezgodny z lektorem; wymuszanie długości ciszą lub zmianą prędkości głosu.
- Narzucanie sztywnego kontraktu 8 scen / 18 s projektom w trybach 4–5 i 6–8.
- Ogłaszanie „virala” po jednym odcinku lub z próby <5 publikacji na platformę.

## Dostarczenie zmiany
1. Zmień kod/prompt w repozytorium (nie tylko opis w czacie). 2. Dopisz/aktualizuj test w `scripts/test-*.ts` i skrypt `test:*` w `package.json` (stosownie do warstwy: `test:retention-qa`, `test:karaoke-glow-border`, `test:social-contribution-stock`, `test:video-assembly-smoke`). 3. Uruchom `npm run lint && npm run build` oraz właściwe testy. 4. Pokaż diff, wyniki testów i — gdy render jest możliwy — klatki z każdej sceny nowego shorta. 5. Zaktualizuj `docs/SOCIAL-VIDEO-AND-SHORTS-QA.md`, jeśli zmienił się kontrakt.

## Zasoby tej umiejętności
- `references/repo-integration.md` — mapa plików repo Remix, kontraktów i punktów integracji po warstwach.
- `references/cinema-recipes.md` — przepisy reżyserskie: intencje, ruchy, światło, prompty AI i zapytania stockowe dla tematów finansowych.
- `references/audit-short-916.md` — wzorcowy audyt odcinka 916 (ZUS 2027): co było źle i która warstwa pipeline'u za to odpowiada; w Remix pliki `public/assets/aistudio/short-916-*.mp4` to zasoby produkcyjne, nie scratch.
- `scripts/audit_short.py` — audyt MP4: metadane ffprobe, klatki 1/s, plansza kontaktowa, transkrypcja; raport pod bramki QA.
- `scripts/validate_plan.py` — walidacja planu JSON przed renderem wg kontraktu Remix (tryby 4–8 scen, 17–28 s, hook ≤14 słów, budżet 45/52 słowa).
