# Naprawa bramki payoffu CTA i dokończenie generowania skryptu 9:16

Plan usuwa przyczynę błędu walidacji ostatniej sceny CTA przy generowaniu skryptów 9:16 (tryb automatyczny, 8 scen), gwarantując przejście kontroli jakości zarówno dla kart kalkulatorów i ofert, jak i trybu neutralnego.

## User Review & Critical Decisions

> [!NOTE]
> Zakres jest w pełni techniczny i deterministyczny — nie wymaga dodatkowych pytań przed wdrożeniem. Po zatwierdzeniu planu zmiany zostaną od razu wdrożone i zweryfikowane.

- **Gwarancja domknięcia ostatniej sceny**: Normalizator osi czasu bezwarunkowo dopnie spójny payoff oraz domenę docelową (lub neutralne domknięcie informacyjne) bez ucinania domeny limitem znaków i bez pętli naprawczych AI.
- **Spójność reguł QA**: Bramki jakości przed TTS i przed montażem będą rozpoznawać naturalne polskie zwroty korzyści i rozróżniać komunikaty dla trybu neutralnego od trybu kart ofertowych/kalkulatorów.

## 1. Overview & Core Concept

- **What It Does**: Eliminuje sytuacje, w których wygenerowany lub automatycznie skrócony skrypt 8-scenowy zatrzymuje się na błędzie braku powodu kliknięcia (payoffu) w ostatniej scenie CTA.
- **Target Audience / Persona**: Redaktor i operator studia wideo generujący Shorts 9:16 z newsów finansowych (w tym nietypowych tematów ciekawostkowych i podatkowych).
- **Key Value**: Pierwsze wygenerowanie skryptu dla artykułu takiego jak *„Znalazła 250 tys. zł pod śmietnikiem. Czy to się opłaca?”* przechodzi walidację retencyjną i gotowości do montażu bez blokad CTA oraz zbędnych rund naprawczych.

## 2. User Experience & Visual Design

- **Key User Flows**:
  1. Użytkownik uruchamia generowanie skryptu 9:16 (formuła auto, format auto, 8 scen) dla wybranego newsa.
  2. Silnik dobiera zamrożoną decyzję CTA (kalkulator, kategoria, oferta lub neutralne domknięcie informacyjne) i generuje scenariusz.
  3. Warstwa normalizacji osi czasu automatycznie dba o to, by napis ekranowy mieścił się w bezpiecznym limicie długości bez odcięcia domeny docelowej oraz by ostatnia scena miała czytelny payoff zgodny z wybranym trybem karty.
  4. Skrypt trafia bezpośrednio do widoku Reżyserki oraz potoku stock → lektor → montaż, a w przypadku faktycznych błędów trybu neutralnego użytkownik widzi poprawny, nieafiliacyjny komunikat zamiast komunikatu o braku oferty.
- **Visual Identity & Theme**: Bez zmian wizualnych w interfejsie — zachowane zostają istniejące style Tailwind, układ 9:16, strefy bezpieczne oraz brak zbędnych etykiet statusowych w kadrze.
- **Interactive Feedback & Motion**: Błędny komunikat blokujący generowanie znika dla poprawnie domkniętych zakończeń; ewentualne komunikaty walidacyjne w Reżyserce dopasowują treść do trybu CTA.

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — Twardy niezmiennik payoffu i domeny na wyjściu normalizacji scen**
  - *Chosen Approach*: Po przeliczeniu osi czasu i ewentualnych przejściach naprawczych ostatnia scena przechodzi końcową weryfikację tym samym ewaluatorem jakości CTA, który zasila bramkę blokującą; przy niespełnieniu warunku napis ekranowy i lektor są zwięźle podmieniane na bezpieczny wariant dopasowany do kalkulatora, kategorii, oferty lub trybu neutralnego (z zachowaniem limitu 72 znaków na ekranie i budżetu słów).
  - *Why*: Eliminuje lukę, w której przycinanie tekstu do 72 znaków potrafiło obciąć domenę z końca napisu albo gdy nadmiarowe przejście słowne modelu nie zawierało oczekiwanego słowa kluczowego payoffu.
  - *Alternatives Considered*: Zwiększanie liczby prób auto-naprawy przez model językowy — odrzucone, bo wydłuża czas generowania i nie daje gwarancji deterministycznej przed limitem czasu odpowiedzi.
- **Decision 2 — Doprecyzowanie reguł oceny payoffu i komunikatów trybu neutralnego**
  - *Chosen Approach*: Rozszerzenie dopasowania naturalnych polskich zwrotów zachęcających do sprawdzenia wyliczeń lub szczegółów (przy zachowaniu ścisłej blokady ogólników regulaminowych) oraz oddzielenie komunikatu walidacyjnego dla trybu neutralnego w ocenie przed montażem.
  - *Why*: Zapobiega fałszywym odrzuceniom poprawnych zakończeń oraz mylącym komunikatom o braku payoffu kliknięcia w materiałach czysto informacyjnych.
  - *Alternatives Considered*: Osłabienie wymogu payoffu dla wszystkich scen CTA — odrzucone, ponieważ osłabiłoby konwersję na karty kalkulatorów i porównywarek.

## 4. Technical Architecture & Data Strategy

- **Architecture & Component Diagram**:

```
┌───────────────────────────┐     ┌──────────────────────────────┐
│  Wejście newsa i decyzja  │────▶│  Generacja 8 scen + redukcja │
│  CTA (zamrożony snapshot) │     │  długości (<= 58/64 słów)     │
└───────────────────────────┘     └──────────────┬───────────────┘
                                                 │
                                                 ▼
┌───────────────────────────┐     ┌──────────────────────────────┐
│  Bramki Retention QA oraz │◀────│  Normalizator osi czasu CTA  │
│  Pre-Render QA (spójne)   │     │  (limit 72 zn. + niezmiennik)│
└────────────┬──────────────┘     └──────────────────────────────┘
             │ OK
             ▼
┌───────────────────────────┐
│  Gotowy skrypt 9:16       │
│  (Reżyserka -> Stock/TTS) │
└───────────────────────────┘
```

- **Data Model & State**: Zamrożony snapshot decyzji CTA pozostaje jedynym źródłem prawdy dla trybu karty (`product_card`, `category_or_calculator_card`, `neutral_cta`), ścieżki kanonicznej oraz etykiety payoffu na karcie końcowej i w ostatniej scenie.
- **Interactive Component & State Mapping**: Po pomyślnym wygenerowaniu skryptu stan aktywnego projektu zapisuje komplet scen oraz raport QA bez uruchamiania zbędnych ponownych przejść naprawczych; po stronie klienta i serwera używana jest ta sama funkcja oceny CTA, dzięki czemu przycisk generowania lektora i montażu pozostaje odblokowany.
- **Key Sequences & Integrations**: Po zapisaniu poprawek wykonana zostanie symulacja deterministycznej walidacji dla problematycznego tytułu artykułu oraz pełna weryfikacja kompilacji i lintowania aplikacji przed wznowieniem działania serwera.
