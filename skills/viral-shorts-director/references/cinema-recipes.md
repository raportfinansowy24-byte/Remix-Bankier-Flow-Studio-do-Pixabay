# Przepisy reżyserskie — kamera, światło, zapytania

Źródło reguł: umiejętność `muapi-cinema-director` (Intent Mapping, Physical Camera Movements, Lens & Optical Controls, Prompt Optimization Protocol), przełożona na kontrakt repo Remix-Bankier-Flow-Studio-do-Pixabay.

Mapowanie pól w Remix: `visualQuery` ze starego toru → `stockSearchQueries.specific` (zapytanie EN do wyszukiwarki); `camera` → `visualCriteriaPl` (kryteria kadru po polsku, wskazówka reżyserska); `visualMood` → część `visualCriteriaPl`/`negativeExclusions` (światło i grading jako kryterium wyboru, nie gwarancja ruchu w pliku stockowym).

## Formuła promptu AI (gdy generujesz klip zamiast stocku)

`[Shot Type] + [Subject/Action] + [Environment] + [Lighting] + [Camera Movement] + [Lens Effect]`

Pisz technicznie po angielsku, pion 9:16, bez tekstu/logo w obrazie. Jeden spójny ruch na scenę. Unikaj transformacji postaci i sprzecznych ruchów w jednym ujęciu (guardrails muapi-cinema-director).

## Mapa intencji (finanse)

| Intencja w shortcie | Framing | Movement | Lighting / grade |
|---|---|---|---|
| Heroic Reveal (hook: rekord, duża liczba) | Low angle / wide | Crane up, slow orbit | Rim light, high contrast |
| Tense/Uneasy (koszt, strata, podwyżka) | Dutch angle | Handheld, subtelny shake | Low key, harsh shadows |
| Introspective (wniosek dla widza) | Close-up | Slow push in | Rembrandt / window light |
| Majestic/Epic (skala rynku, cała gospodarka) | Extreme wide | Drone flyover (intent) | Golden hour, volumetric |
| Melancholic (konsekwencja, puste konto) | Profile / medium | Slow pull out | Blue hour, desaturated |
| Factual proof (liczba, dokument) | Close-up / insert | Static lub rack focus | Neutral editorial, high clarity |

## Ruchy fizyczne i optyka — słownik do `visualCriteriaPl`

- Dolly in/out — ruch fizyczny po torze ku/od podmiotu (intymność / oddalenie).
- Truck left/right — ruch lateralny, równoległy do akcji.
- Crane/jib — zamiatający ruch pionowy z wysokości (ujęcia epickie).
- Orbit — kołowy wokół centrum (heroiczne prezentacje).
- Pedestal — zmiana wysokości bez pochylania.
- Rack focus — przesunięcie ostrości między planami (np. twarz → kwota na dokumencie).
- Shallow DOF / bokeh — płytka głębia ostrości; anamorphic — flary poziome, kinowy charakter.
- Zasada: maksymalnie 1 ruch główny + ewentualnie optyka. Nigdy dolly-in i dolly-out jednocześnie.

## Dobór modelu AI (gdy generujesz)

- Veo3/Veo — wolne, wysokiej jakości, estetyczne kadry statyczne lub powolne.
- Kling — złożony ruch postaci i fizyka (ręce, kalkulator, papiery).
- Luma/Seedance — szybkie, dynamiczne sekwencje.
Zawsze zachowaj podział: zapytanie stockowe ≠ prompt generatora. W Remix prompt generatora to opis klipu AI; zapytanie stockowe trafia do `stockSearchQueries` i nie może zawierać kamery ani emocji.

## Zapytania stockowe EN — przepisy tematyczne

Zasada: widoczny podmiot + czynność + miejsce/obiekt. Bez kamery, emocji i liczb. Każda scena osobne zapytanie (`stockSearchQueries.specific`, potem `metaphor`/`broad`).

| Temat sceny | Dobre zapytania (EN) | Unikać |
|---|---|---|
| Składki ZUS / koszty pracodawcy | `payroll costs calculator desk`, `small business owner reviewing expenses`, `employee payslip close up`, `accountant calculating social insurance contributions` | koty, biurka lifestyle bez kontekstu pracy, klawiatury „home office” bez dokumentów |
| PIT / podatki | `tax documents calculator close up`, `person completing tax return laptop`, `accountant reviewing tax forms` | banknoty dekoracyjne bez czynności |
| Kredyt / rata | `mortgage advisor explaining loan documents to couple`, `home buyers reviewing mortgage paperwork` | makiety domów, klucze bez kontekstu kredytu |
| Giełda / indeksy | `investor analyzing stock index chart monitor`, `stock exchange trading screens` | wykresy z obcymi tickerami jako „dowód” liczby |
| Oszczędności / konto | `person checking savings account smartphone`, `hands counting cash wallet` | skarbonki stockowe w scenie o procentach |
| Inflacja / ceny | `shopper comparing grocery price labels`, `supermarket shelf price tags close up` | koszyki lifestyle bez cen |

## Przykłady reżyserskie dla shorta o składkach ZUS 2027

1. **Hook (pierwsze ~2 s) — Tense/Heroic:** `stockSearchQueries.specific: "small business owner reviewing payroll costs at desk with calculator"`, `visualCriteriaPl: "średni plan, twarz przedsiębiorcy i kalkulator, szybkie zbliżenie, niskie światło biurowe z ostrymi cieniami z okna"`. Pierwsza klatka: twarz + kalkulator + duża liczba na napisie.
2. **Dowód (limit 300 tys.) — Factual:** `stockSearchQueries.specific: "close up of employment contract and calculator on desk"`, `visualCriteriaPl: "zbliżenie na dokument i kalkulator, neutralne światło editorial"`. Liczbę pokazuje napis/karta, nie stock.
3. **Konsekwencja (mniej na koncie) — Melancholic:** `stockSearchQueries.specific: "person looking at bank account balance on smartphone"`, `visualCriteriaPl: "plan profilowy, powolne oddalenie, chłodny grading, miękkie światło z okna"`.
4. **CTA:** wyłącznie scena `payoff_cta` + karta końcowa z domeną `raport-finansowy24.pl` — bez przypadkowego stocku.

## Światło — przepisy (do `visualCriteriaPl`)

Opisuj fizyczne relacje: źródło, kierunek, odbicia. Przykłady: „Neon reflections shimmering on rain-slicked asphalt” (model rozumie relacje), „Volumetric god rays through office blinds”, „Rembrandt portrait lighting, soft window key”, „Teal-and-orange grade, rim light separating subject from navy background”. Marka RaportFinansowy24: granat + limonka/czerwień akcentów na planszach; stock trzymaj spójny gradingiem, ale nie udawaj, że resolver wymusza mood — mood kieruje wyborem, QA weryfikuje sensowność klatki.
