import assert from 'node:assert/strict';
import {
  CONSUMER_DEBT_FALLBACK_QUERIES,
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES,
  isCandidateVisuallyBlocked,
  isConsumerDebtContext,
  isSocialContributionContext,
  scoreCandidateDeterministic,
  type StockCandidate,
} from '../server/stockVideo.ts';

// Regression: short #916 (ZUS 2027) opened with a kitten on a keyboard because the
// stock resolver had no social-contribution/payroll topic branch.
assert.equal(
  isSocialContributionContext('Limit składek ZUS wzrośnie ponad 300 tysięcy złotych'),
  true,
  'Detektor musi rozpoznawać składki ZUS',
);
assert.equal(
  isSocialContributionContext('payroll costs for small business owner'),
  true,
  'Detektor musi rozpoznawać payroll EN',
);
assert.equal(
  isSocialContributionContext('social insurance contributions 2027'),
  true,
  'Detektor musi rozpoznawać social insurance EN',
);
assert.equal(
  isSocialContributionContext('Rata kredytu hipotecznego spadnie po obniżce stóp'),
  false,
  'Detektor nie może łapać scen kredytowych',
);
assert.equal(
  isSocialContributionContext('Indeks WIG20 rośnie trzeci dzień z rzędu'),
  false,
  'Detektor nie może łapać scen giełdowych',
);
assert.equal(
  isConsumerDebtContext('Czy konsolidacja kredytów się opłaca?'),
  true,
  'Detektor musi rozpoznawać konsolidację kredytów',
);
assert.equal(
  isConsumerDebtContext('Indeks WIG20 rośnie trzeci dzień z rzędu'),
  false,
  'Detektor długu nie może łapać scen giełdowych',
);

assert.ok(
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES.some((q) => q.includes('payroll')),
  'Aliasy payroll muszą istnieć w fallbackach',
);
assert.ok(
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES.some((q) => q.includes('social insurance')),
  'Aliasy social insurance muszą istnieć w fallbackach',
);
assert.ok(
  CONSUMER_DEBT_FALLBACK_QUERIES.some((q) => q.includes('loan') || q.includes('debt')),
  'Aliasy kredytowe muszą istnieć w fallbackach',
);

const baseCandidate: StockCandidate = {
  candidateKey: 'pexels-1',
  provider: 'pexels',
  providerVideoId: '1',
  pageUrl: 'https://example.com/video/1',
  downloadUrl: 'https://example.com/video/1.mp4',
  previewImageUrl: '',
  width: 1080,
  height: 1920,
  durationSec: 8,
  fileSizeBytes: 1000,
  authorName: 'test',
  tags: '',
  queryUsed: '',
  queryTierScore: 3,
};

const kittenCandidate: StockCandidate = {
  ...baseCandidate,
  tags: 'kitten keyboard home office',
  queryUsed: 'home office keyboard desk',
};

assert.equal(
  isCandidateVisuallyBlocked(
    kittenCandidate,
    'Zmiany w składkach ZUS 2027',
    'Limit składek ZUS wzrośnie',
  ),
  true,
  'Kotek w scenie ZUS musi być zablokowany',
);

const payrollCandidate: StockCandidate = {
  ...baseCandidate,
  tags: 'business owner calculator documents desk',
  queryUsed: 'small business owner reviewing payroll costs at desk with calculator',
};

assert.equal(
  isCandidateVisuallyBlocked(
    payrollCandidate,
    'Zmiany w składkach ZUS 2027',
    'Limit składek ZUS wzrośnie',
  ),
  false,
  'Wizual biznesowy payroll nie może być blokowany w scenie ZUS',
);

const tradingCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pixabay-trading-chart',
  tags: 'stock market trading candlestick chart investor laptop',
  queryUsed: 'investor analyzing stock market chart monitor',
};

assert.equal(
  isCandidateVisuallyBlocked(
    tradingCandidate,
    'Czy konsolidacja kredytów się opłaca?',
    'Jedna niższa rata po połączeniu kilku kredytów i RRSO 8,07 procent',
  ),
  true,
  'Stock tradingowy musi być blokowany w scenie konsolidacji kredytów',
);

const loanDocumentsCandidate: StockCandidate = {
  ...baseCandidate,
  tags: 'borrower loan documents calculator bills desk',
  queryUsed: 'person reviewing loan documents with calculator',
};

assert.equal(
  isCandidateVisuallyBlocked(
    loanDocumentsCandidate,
    'Czy konsolidacja kredytów się opłaca?',
    'Jedna niższa rata po połączeniu kilku kredytów',
  ),
  false,
  'Stock dokumentów kredytowych musi przechodzić dla konsolidacji',
);

const hookScene = {
  index: 1,
  startSec: 0,
  endSec: 2,
  targetDurationSec: 2,
  role: 'hook' as const,
  roleLabel: 'Hook',
  visualCriteriaPl: 'Pasek wynagrodzenia i kalkulator na biurku',
  negativeExclusions: ['koty', 'zwierzęta'],
  stockSearchQueries: {
    specific: 'employee payslip and calculator close up on desk',
    metaphor: 'payroll costs calculator desk',
    broad: 'business finance desk',
  },
  onScreenText: 'Składki ZUS wzrosną',
  voiceoverPl: 'Składki ZUS wzrosną.',
  estimatedSpeechSec: 1.8,
};

const genericOfficeCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pixabay-generic-office',
  tags: 'office desk laptop business',
  queryUsed: 'business finance desk',
  durationSec: 18,
};

assert.ok(
  scoreCandidateDeterministic(payrollCandidate, hookScene) >
    scoreCandidateDeterministic(genericOfficeCandidate, hookScene),
  'Hook payroll z kalkulatorem musi wygrać z generycznym biurkiem',
);

const falseSubstringHookCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pexels-taxi-skyline',
  tags: 'yellow taxi traffic city skyline billboard',
  queryUsed: 'employee payslip and calculator close up on desk',
  queryTierScore: 3,
  durationSec: 6,
};

const actionHookCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pexels-action-calculator',
  tags: 'hands checking calculator payslip',
  queryUsed: 'payroll costs calculator desk',
  queryTierScore: 2,
  durationSec: 6,
};

assert.ok(
  scoreCandidateDeterministic(actionHookCandidate, hookScene) >
    scoreCandidateDeterministic(falseSubstringHookCandidate, hookScene),
  'Podciągi typu taxi/billboard/skyline nie mogą udawać słów tax/bill w hooku',
);

const debtHookScene = {
  ...hookScene,
  visualCriteriaPl: 'Dokumenty kredytowe, rachunki i kalkulator rat',
  stockSearchQueries: {
    specific: 'person reviewing loan documents with calculator',
    metaphor: 'borrower comparing loan payments and bills at desk',
    broad: 'credit card bills calculator finance',
  },
  onScreenText: '30 tys. zł długów',
  voiceoverPl: 'Trzydzieści tysięcy złotych długów niszczy budżet.',
};

const portraitCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pexels-portrait',
  tags: 'portrait businessman office serious man',
  queryUsed: 'worried businessman office portrait',
};

assert.ok(
  scoreCandidateDeterministic(loanDocumentsCandidate, debtHookScene) >
    scoreCandidateDeterministic(portraitCandidate, debtHookScene),
  'Hook object-first z dokumentami musi wygrać z samym portretem',
);

const pastDueBillCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pexels-past-due',
  tags: 'man holding past due overdue bill invoice',
  queryUsed: 'person reviewing loan bills',
};

assert.equal(
  isCandidateVisuallyBlocked(
    pastDueBillCandidate,
    'Czy konsolidacja kredytów się opłaca?',
    'Trzydzieści tysięcy złotych długów niszczy budżet.',
  ),
  true,
  'Anglojęzyczne wezwanie PAST DUE musi być blokowane w polskich tematach finansowych',
);

const stockChartCandidate: StockCandidate = {
  ...baseCandidate,
  candidateKey: 'pexels-stock-chart',
  tags: 'laptop screen stock chart finance',
  queryUsed: 'financial chart laptop',
};

assert.equal(
  isCandidateVisuallyBlocked(
    stockChartCandidate,
    'Czy konsolidacja kredytów się opłaca?',
    'RRSO osiem i siedem setnych procenta.',
  ),
  true,
  'Wykres stock chart musi być blokowany przy konsolidacji kredytów',
);

console.log('Social contribution stock regression test passed: detektor ZUS/payroll + blokada zwierząt + hook scoring.');
