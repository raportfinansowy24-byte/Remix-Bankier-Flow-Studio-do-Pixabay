import assert from 'node:assert/strict';
import {
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES,
  isCandidateVisuallyBlocked,
  isSocialContributionContext,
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

assert.ok(
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES.some((q) => q.includes('payroll')),
  'Aliasy payroll muszą istnieć w fallbackach',
);
assert.ok(
  SOCIAL_CONTRIBUTION_FALLBACK_QUERIES.some((q) => q.includes('social insurance')),
  'Aliasy social insurance muszą istnieć w fallbackach',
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

console.log('Social contribution stock regression test passed: detektor ZUS/payroll + blokada zwierząt.');
