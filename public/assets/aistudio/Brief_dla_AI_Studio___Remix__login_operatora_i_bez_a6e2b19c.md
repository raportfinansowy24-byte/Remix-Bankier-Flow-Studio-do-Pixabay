# Brief dla AI Studio — Remix: login operatora i bezpieczny eksport

**Repozytorium:** `raportfinansowy24-byte/Remix-Bankier-Flow-Studio-do-Pixabay`  
**Cel:** dokończyć i przetestować autoryzację operatora oraz bezpieczny transfer danych/MP4 do `moj-publikator`.  
**Stan odniesienia audytu:** `main` na SHA `5ef4f80` (20.12.2026). Przed edycją sprawdź aktualny branch i `git status`; nie nadpisuj zmian z workspace AI Studio.

## Powiązane zaległości

- Remix issue [#1 — zabezpieczenia renderera Shorts](https://github.com/raportfinansowy24-byte/Remix-Bankier-Flow-Studio-do-Pixabay/issues/1): smoke test istnieje, ale pozostaje sprawdzenie autoryzacji renderowania i test integracyjny.
- Publisher issue [#26 — zabezpieczenie eksportu assembly](https://github.com/raportfinansowy24-byte/moj-publikator/issues/26): eksport assembly nie może pozostawać anonimowo dostępny.
- Publisher issue [#34 — least-privilege dostęp do `socialMeta`](https://github.com/raportfinansowy24-byte/moj-publikator/issues/34): publikator potrzebuje oryginalnych metadanych bez otrzymywania szerokiego `service_role`.

## Zakres do wdrożenia w kodzie

### 1. Login i sesja operatora

- Dodaj logowanie operatora przez serwerowe `OPERATOR_PASSWORD`; `OPERATOR_USERNAME` ma mieć domyślną wartość `operator`.
- Hasło ma pozostać wyłącznie po stronie serwera. Nie umieszczaj go w bundle przeglądarki, HTML, sourcemapach, logach ani odpowiedziach API.
- Użyj podpisanej sesji HMAC z cookie `HttpOnly`, `SameSite=Strict`, `Secure` w produkcji i TTL 8 godzin. Weryfikuj podpis w stałym czasie.
- Dodaj ograniczenie prób logowania i poprawne wylogowanie po stronie serwera. Błędna lub brakująca konfiguracja ma kończyć się odmową dostępu, nie otwartym trybem.
- Dodaj prosty ekran logowania i widoczny przycisk wylogowania. Obsłuż wygasłą sesję w UI bez pętli przekierowań.
- W `.env.example` umieść wyłącznie nazwy i bezpieczne placeholdery. Nie generuj prawdziwego hasła i nie proś o nie w czacie.

### 2. Autoryzacja aplikacji

- Wymagaj sesji operatora dla panelu oraz zwykłych API odczytu/zapisu używanych przez UI.
- Pozostaw publiczne tylko niezbędne health-checki (`/health`, `/api/health`), login/logout, pliki statyczne oraz jawnie wydzielone API maszyna–maszyna, które ma własne sprawdzanie klucza.
- Zachowaj istniejącą ochronę `/api/publisher/shorts*` przez jej własny `PUBLISHER_API_KEY`. Nie osłabiaj ani nie zastępuj jej cookie operatora.
- Zabezpiecz `POST /api/assembly/render` sesją operatora. Sprawdź także pozostałe trasy renderowania i operacje kosztowne, aby nie pozostawić nieuwierzytelnionego wywołania.
- Nie zmieniaj zachowania `/live`; ma pozostać fail-closed, bez połączenia w UI.

### 3. Eksport assembly dla UI i publikatora

Eksport jest wykorzystywany zarówno przez UI przeglądarkowe, jak i backend `moj-publikator`. Nie zabezpieczaj go samym kluczem API, który przeglądarka musiałaby ujawniać.

- Trasy `GET /api/assembly/job/:jobId` i `GET /api/assembly/files/:jobId/:filename` mają akceptować **albo** prawidłową sesję operatora (obsługa UI), **albo** nagłówek serwer–serwer `x-generator-assembly-export-key`.
- Weryfikuj nagłówek względem serwerowej zmiennej `GENERATOR_ASSEMBLY_EXPORT_KEY`, bez porównania zwykłym `===`; nie przyjmuj klucza z query string.
- Po poprawnym uwierzytelnieniu sprawdzaj, czy `jobId` istnieje i czy żądany plik należy do tego joba. Waliduj nazwę pliku i ścieżkę przed odczytem. Odrzuć path traversal, plik spoza dozwolonego katalogu i cross-job access.
- Nie zwracaj ścieżek systemowych, sekretów ani niepotrzebnych metadanych. Nie loguj wartości nagłówka.

### 4. Bezpieczne udostępnianie `socialMeta`

Zanim publikator będzie mógł pobierać dokładne metadane, sprawdź ich rzeczywisty typ i źródło w repozytorium. Nie zgaduj struktury.

- Preferowane rozwiązanie: wąski, serwerowy endpoint generatora zabezpieczony tym samym kluczem eksportowym, który zwraca wyłącznie zatwierdzoną listę pól istniejącego `socialMeta` dla wskazanego joba.
- Odczyt wykonaj po stronie generatora z użyciem istniejącego serwerowego połączenia. Nie przekazuj Supabase `service_role` do publikatora jako skrótu.
- Nie zwracaj całego rekordu `plan`, danych użytkownika, kluczy ani innych pól bazy. Zastosuj allowlistę pól po ustaleniu jej na podstawie typów i istniejącego kodu.
- Jeśli obecna architektura nie pozwala bezpiecznie odczytać tych danych, opisz dokładnie brak i zaproponuj najmniejszą zmianę. Nie twórz tabel, polityk RLS ani migracji produkcyjnych w tym zadaniu.

## Zmienne środowiskowe

- `OPERATOR_PASSWORD` — sekret operatora, w Railway wpisywany bezpośrednio przez właściciela; rekomendowana losowa wartość 32+ znaków.
- `OPERATOR_USERNAME` — opcjonalny, domyślnie `operator`.
- `GENERATOR_ASSEMBLY_EXPORT_KEY` — nowy sekret serwer–serwer, minimum 32 losowe znaki; ta sama wartość musi być dodana osobno do Remix i `moj-publikator`.

Nie zapisuj wartości żadnego sekretu w repozytorium ani w dokumentacji. Nie zmieniaj Railway i nie wdrażaj aplikacji.

## Testy i kryteria akceptacji

1. Dodaj `npm run test:operator-auth` lub równoważny test.
2. Pokryj: brak hasła konfiguracyjnego, prawidłowe/błędne logowanie, limit prób, podpis/wygaśnięcie sesji, logout, cookie flags, dostęp z UI i odmowę dla API bez sesji.
3. Pokryj obie trasy eksportu: brak/błędny/poprawny sekret; sesję operatora; nieistniejący job; obcy plik; path traversal i cross-job. Testy nie pobierają prawdziwego MP4.
4. Pokryj `POST /api/assembly/render` bez sesji i z sesją.
5. Jeśli dodano endpoint `socialMeta`, przetestuj allowlistę, odmowę bez sekretu, nieistniejący job i brak wycieku pełnego rekordu.
6. Uruchom typecheck/lint, wszystkie istniejące niepłatne testy powiązane z assembly/auth oraz production build. Wykonaj `git diff --check` i pokaż podsumowanie diffu.
7. Health-checki i pliki statyczne nadal działają. Nie ujawniaj sekretów w błędach ani logach.

## Ograniczenia operacyjne

- Nie ustawiaj sekretów w Railway, nie zmieniaj konfiguracji produkcyjnej, nie uruchamiaj deploymentu, merge’u ani publikacji.
- Nie włączaj `GENERATOR_ASSEMBLY_READ_ENABLED`; ma pozostać wyłączone do osobnej, udokumentowanej weryfikacji obu usług.
- Nie rejestruj webhooka Telegrama, nie wywołuj endpointu sync i nie pobieraj ani nie wysyłaj rzeczywistego MP4.
- Nie zamykaj ani nie komentuj issue GitHub. Zwróć listę zmienionych plików, testy, wyniki, ograniczenia i dokładne nazwy sekretów do późniejszego ustawienia przez właściciela.
