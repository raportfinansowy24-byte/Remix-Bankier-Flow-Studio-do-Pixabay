# Plan wdrożenia kart ofert, kategorii i kalkulatorów w shortach 9:16

## Decyzja główna

Wdrażamy domyślnie **wariant 3**: krótką belkę w scenie przedfinałowej oraz pełną kartę końcową. Karta nie pojawia się w każdym shortcie. System wybiera jeden z trzech wariantów:

1. **`product_card`** — konkretna oferta, gdy dopasowanie jest bezpośrednie i wystarczająco pewne;
2. **`category_or_calculator_card`** — kategoria albo kalkulator, gdy temat dotyczy głównie ZUS, PIT, podatków, inflacji, wynagrodzeń lub innych zagadnień makroekonomicznych;
3. **`neutral_cta`** — neutralne CTA bez karty afiliacyjnej, gdy dopasowanie jest słabe.

Nie wolno wymuszać konkretnego produktu tylko dlatego, że short dotyczy pieniędzy lub banku.

## Najważniejsza zasada oszczędzania tokenów i pracy systemu

Każdy etap należy wykonać tylko raz i przekazywać jego wynik dalej. Nie wolno wielokrotnie pobierać tych samych ofert, ponownie analizować tego samego newsa ani generować ponownie TTS bez wyraźnej potrzeby.

### Zasada jednego snapshotu

Dla każdego shorta system tworzy jeden obiekt `offerDecisionSnapshot`, który zawiera:

- wybrany typ CTA;
- wybraną ofertę, kategorię lub kalkulator;
- uzasadnienie dopasowania;
- wynik dopasowania i zastosowany próg;
- kanoniczny URL docelowy;
- dane wyświetlane na karcie;
- identyfikator i datę wersji danych ofertowych;
- źródło danych oraz status aktualności.

Ten snapshot jest używany przez:

- Reżyserkę;
- generator skryptu;
- QA;
- TTS;
- montaż FFmpeg;
- planszę końcową;
- opis publikacji i przypięty komentarz.

Po jego utworzeniu system nie powinien ponownie pytać modelu o tę samą decyzję. Zmiana oferty przez użytkownika tworzy nowy snapshot i uruchamia tylko niezbędne dalsze etapy.

## Źródła danych i ich hierarchia

Fakty i liczby dotyczące newsa nadal pochodzą z **Bankier.pl**. Nie wolno zastępować nimi danych z porównywarki.

Dane ofertowe pochodzą z katalogu porównywarki i ewentualnie z drugiego, skonfigurowanego feedu ofertowego. Połączenie źródeł jest dozwolone tylko po normalizacji i deduplikacji.

Należy przyjąć następującą hierarchię:

1. kanoniczny URL i status aktywności z katalogu `raport-finansowy24.pl`;
2. parametry produktu z aktualnego źródła ofertowego;
3. dane dodatkowe z drugiego feedu tylko wtedy, gdy są zgodne i mają nowszą datę aktualizacji;
4. brak potwierdzenia — brak konkretnej karty produktu.

Nie należy zakładać, że oba źródła są równorzędne. Przed implementacją trzeba potwierdzić ich rzeczywiste API, format danych, częstotliwość aktualizacji i dostępne pola.

## Przepływ bez powtarzania pracy

### Etap 1: wybór artykułu

1. Użytkownik wybiera news.
2. System zapisuje identyfikator artykułu, tytuł, URL i źródło `Bankier.pl`.
3. Jeśli ten sam artykuł był już przetwarzany, system korzysta z zapisanej wersji zamiast ponownie analizować tekst.

### Etap 2: przygotowanie katalogu ofert

1. Katalog jest synchronizowany okresowo, a nie przy każdym kliknięciu i nie przy każdej scenie.
2. Znormalizowany katalog zapisuje się w istniejącej bazie Supabase lub w istniejącym mechanizmie cache.
3. Każdy rekord ma `updatedAt`, `expiresAt`, `source`, `canonicalUrl` i stabilny identyfikator.
4. Przy tworzeniu shorta system korzysta z aktualnego cache.
5. Ponowna synchronizacja następuje tylko po wygaśnięciu cache, ręcznym odświeżeniu albo wykryciu braku danych.

### Etap 3: deterministyczny wybór CTA

Najpierw działa tani, deterministyczny filtr oparty na kategorii newsa i słowach kluczowych. Nie należy uruchamiać Gemini do każdej oferty.

- Bezpośredni temat produktu, np. konto, lokata, kredyt lub opłata bankowa, może prowadzić do `product_card`.
- Temat pośredni, np. ZUS, PIT, podatek, inflacja albo wynagrodzenia, domyślnie prowadzi do kalkulatora lub kategorii.
- Słabe dopasowanie prowadzi do `neutral_cta`.

Model może zostać użyty najwyżej raz do rozstrzygnięcia niejednoznacznego przypadku. Jego wynik musi być zapisany w snapshotcie. Nie wolno uruchamiać osobnego wywołania dla listy tematów, Reżyserki, generatora skryptu i montażu.

### Etap 4: generowanie skryptu

Generator otrzymuje gotowy snapshot CTA. Nie ma ponownie wybierać produktu.

Skrypt ma zachować rozdział:

- fakty i liczby newsa — z Bankier.pl;
- dane oferty — z zatwierdzonego snapshotu katalogu;
- obliczenia indywidualne — z kalkulatora po przejściu użytkownika do narzędzia;
- aktualne porównanie ofert — z porównywarki.

Mostek narracyjny powinien być naturalny i krótki. Nazwa banku, kwota premii, oprocentowanie i inne szybko zmieniające się dane powinny być przede wszystkim na karcie ekranowej. Lektor nie powinien powtarzać wszystkich parametrów oferty.

### Etap 5: ręczna kontrola przed płatnym TTS

Przed TTS użytkownik może:

- zaakceptować snapshot;
- zmienić produkt na inną pasującą ofertę;
- przełączyć produkt na kategorię lub kalkulator;
- wyłączyć kartę i zostawić neutralne CTA;
- zobaczyć podgląd karty oraz docelowego URL.

Po tej decyzji snapshot zostaje zamrożony dla danego renderu.

### Etap 6: QA i TTS

QA sprawdza jeden zamrożony snapshot oraz skrypt. TTS uruchamia się dopiero po:

- zatwierdzeniu CTA;
- potwierdzeniu kompletu klipów stockowych;
- przejściu QA;
- sprawdzeniu długości shorta w zakresie **17–28 sekund**.

Jeśli TTS istnieje i nie jest oznaczony jako nieaktualny, system używa zapisanego pliku. Błąd stocków, ponowny podgląd karty ani ponowny montaż nie mogą automatycznie generować TTS drugi raz.

Ponowny TTS jest dozwolony tylko po:

- zmianie tekstu lektora;
- zmianie wersji językowej lub głosu;
- ręcznym kliknięciu regeneracji;
- oznaczeniu istniejącego TTS jako nieaktualnego.

## Czas i układ karty w filmie 17–28 sekund

Short zawsze ma od **17 do 28 sekund**. Nie stosować założeń dla filmów 10-, 12- ani 15-sekundowych.

| Długość shorta | Belka przedfinałowa | Pełna karta końcowa |
|---|---:|---:|
| 17–19 s | 1,5–2 s | 2,5–3 s |
| 20–24 s | około 2 s | 3–4 s |
| 25–28 s | 2–3 s | 4–5 s |

Belka nie może zasłaniać kluczowych napisów, twarzy ani głównego obiektu. Pełna karta pozostaje w bezpiecznej strefie 9:16 i zawiera tylko informacje potrzebne do decyzji:

- nazwę produktu albo kategorii;
- jedną główną korzyść;
- jeden najważniejszy parametr;
- CTA, np. „Sprawdź aktualne warunki — link w opisie”.

Nie umieszczać na karcie pełnego regulaminu ani drobnego tekstu.

## Reguły dopasowania

### Konkretna oferta

`product_card` jest dozwolona tylko wtedy, gdy:

- temat newsa bezpośrednio pasuje do produktu;
- oferta jest aktywna;
- istnieje kanoniczny URL;
- parametry wyświetlane na karcie są potwierdzone;
- wynik dopasowania przekracza ustalony wysoki próg.

### Kategoria lub kalkulator

`category_or_calculator_card` jest domyślna dla newsów o:

- ZUS;
- PIT i podatkach;
- inflacji;
- wynagrodzeniach;
- składkach;
- stopach procentowych;
- zmianach prawnych i makroekonomicznych.

CTA powinno prowadzić do konkretnego kalkulatora, kategorii albo porównania. Przykłady:

- „Sprawdź, jak zmiana wpływa na Twoją wypłatę”;
- „Oblicz składkę ZUS”;
- „Sprawdź wpływ zmian PIT na swoje dochody”;
- „Porównaj aktualne oferty oszczędnościowe”.

### Neutralne CTA

`neutral_cta` stosować, gdy dopasowanie jest słabe albo dane ofertowe są nieaktualne. Przykłady:

- „Sprawdź szczegóły w źródle”;
- „Obserwuj po więcej informacji finansowych”;
- „Zobacz pełną analizę”.

## Deep linki i publikacja

Publicznie pokazujemy kanoniczny URL w domenie `raport-finansowy24.pl`, a nie surowy link partnerski.

Priorytet URL:

1. konkretna podstrona aktywnej oferty;
2. odpowiednia podstrona kategorii;
3. podstrona kalkulatora;
4. neutralne CTA bez linku ofertowego, jeśli nie ma poprawnego celu.

Nie używać strony głównej jako domyślnego zastępstwa dla brakującego deep linku. Jeśli nie ma właściwego celu, trzeba wybrać kategorię, kalkulator albo neutralne CTA.

Link afiliacyjny może pozostać atrybutem wewnętrznym do pomiaru, ale nie może zastępować kanonicznego celu widocznego dla użytkownika.

## Zmiany w modelu danych

Wystarczy dodać jeden zestaw pól do istniejącego rekordu shorta lub powiązanego obiektu CTA:

- `offerDecisionSnapshot`;
- `ctaMode`;
- `offerId` lub `categoryId`;
- `canonicalUrl`;
- `displayLabel`;
- `displayValue`;
- `fitScore`;
- `fitReason`;
- `sourceVersion`;
- `snapshotCreatedAt`;
- `isStale`.

Nie tworzyć drugiego, równoległego katalogu danych, jeśli istniejąca baza Supabase może przechować znormalizowany katalog i snapshot decyzji.

## Kolejność wdrożenia

### Faza 1 — bezpieczny fundament

1. Zidentyfikować istniejące tabele, endpointy i źródła ofert.
2. Znormalizować katalog do jednego kontraktu.
3. Dodać cache i wersję danych.
4. Dodać `offerDecisionSnapshot`.
5. Dodać trzy tryby CTA.
6. Dodać testy progów dopasowania.

### Faza 2 — integracja ze skryptem i TTS

1. Przekazać snapshot do generatora skryptu.
2. Dodać mostek narracyjny bez ponownego wyboru produktu.
3. Zachować obecne QA liczb, źródeł, CTA i długości.
4. Utrzymać zasadę: stocki → QA → istniejący TTS lub pojedyncza generacja TTS.

### Faza 3 — karta i montaż

1. Dodać belkę przedfinałową.
2. Dodać kartę końcową.
3. Dodać bezpieczne strefy 9:16.
4. Dodać walidację czytelności i długości karty.
5. Przetestować MP4 w zakresie 17–28 sekund.

### Faza 4 — publikacja i pomiar

Dopiero po poprawnym działaniu poprzednich faz dodać:

- głęboki link w opisie;
- wariant przypiętego komentarza;
- pomiar kliknięć i wybranej kategorii;
- raportowanie konwersji.

Nie łączyć tej fazy z pierwszym wdrożeniem kart, żeby ograniczyć zakres zmian i liczbę miejsc wymagających debugowania.

## Warunki akceptacji

Implementację można uznać za gotową, gdy:

- short z bezpośrednim dopasowaniem pokazuje jedną właściwą ofertę;
- short o ZUS, PIT lub podatkach domyślnie pokazuje kalkulator albo kategorię;
- słabe dopasowanie kończy się neutralnym CTA;
- fakty newsa są oznaczone jako pochodzące z Bankier.pl;
- dane karty pochodzą z zatwierdzonego snapshotu;
- zmiana oferty przed TTS nie wymaga ponownego generowania całego skryptu, jeśli nie zmienia tekstu lektora;
- zapisany TTS jest wykorzystywany ponownie i nie jest generowany drugi raz bez powodu;
- karta nie zasłania napisów ani głównego obrazu;
- finalny MP4 ma 17–28 sekund i format 1080×1920;
- brak danych ofertowych nie blokuje shorta informacyjnego — system przechodzi do kalkulatora, kategorii albo neutralnego CTA;
- testy TypeScript, build, bundle, QA i renderu MP4 przechodzą poprawnie.

## Czego nie wdrażać w pierwszym kroku

Nie należy od razu dodawać:

- drugiego niezależnego systemu rankingowego;
- osobnego wywołania Gemini dla każdej sceny i każdej oferty;
- automatycznego ponownego generowania skryptu po zmianie samej karty;
- ponownego generowania TTS po błędzie stocków;
- publikacji na platformach;
- rozbudowanej telemetrii przed potwierdzeniem poprawności podstawowego renderu.

Najpierw trzeba zapewnić jeden spójny snapshot decyzji, poprawne CTA i bezpieczny render. Dopiero potem rozszerzać pomiar i automatyzację.
