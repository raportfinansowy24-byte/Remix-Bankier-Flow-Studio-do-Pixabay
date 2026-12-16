export type BankierCategory =
  | 'wiadomosci'
  | 'gielda'
  | 'finanse'
  | 'waluty'
  | 'firma';

export type HookFormula =
  | 'auto'
  | 'contrarian'
  | 'mistake_warning'
  | 'list_tease';

export type CanonicalHookFormula = 'contrarian' | 'warning' | 'ranking';

export type VideoFormat =
  | 'auto'
  | 'edukacja_rozrywka'
  | 'ostrzezenie_przed_bledem'
  | 'ranking_porownanie'
  | 'przed_po'
  | 'obalanie_mitu';

export type CanonicalVideoFormat = Exclude<VideoFormat, 'auto'>;

export type SceneCountMode = '8' | 'auto' | '4-5' | '6-8';

export type CaptionRenderMode =
  | 'headline_plus_karaoke'
  | 'karaoke_voiceover'
  | 'on_screen_only';

export type CaptionStyle = 'red_karaoke' | 'white_red' | 'neutral';

export type StockSceneRole =
  | 'hook'
  | 'fact'
  | 'proof'
  | 'context'
  | 'payoff_cta';

export type OfferIntegrationMode =
  | 'bridge_and_comment'
  | 'comment_only'
  | 'none';

export type CtaDecisionMode =
  | 'product_card'
  | 'category_or_calculator_card'
  | 'neutral_cta';

export type OfferCategory =
  | 'kredyt-gotowkowy'
  | 'kredyt-hipoteczny'
  | 'kredyt-konsolidacyjny'
  | 'konto-osobiste'
  | 'lokata-oszczednosci'
  | 'konto-firmowe'
  | 'karta-kredytowa'
  | 'pozyczka-pozabankowa'
  | 'ubezpieczenia'
  | 'pozostale';

export interface UnifiedOfferRecord {
  id: string;
  title: string;
  category: OfferCategory;
  categoryLabel: string;
  source: 'comparator' | 'offers-feed' | 'custom';
  enabled: boolean;
  canonicalUrl: string;
  internalTrackingUrl?: string;
  logoUrl?: string;
  partnerDomain: string;
  keyBenefit: string;
  highlights: string[];
  newsKeywords: string[];
  rrsoPercent?: number;
  bonusPln?: number;
  isPromoted?: boolean;
  updatedAt: string;
  expiresAt: string;
  sourceVersion: string;
  confirmedMetrics: boolean;
}

export interface OfferDecisionSnapshot {
  id: string;
  ctaMode: CtaDecisionMode;
  offerId?: string;
  categoryId?: string;
  calculatorId?: string;
  fitScore: number;
  thresholdApplied: number;
  fitReason: string;
  canonicalUrl: string;
  internalTrackingUrl?: string;
  logoUrl?: string;
  displayLabel: string;
  displayBenefit: string;
  displayValue: string;
  displayCta: string;
  preFinalBarLabel?: string;
  preFinalBarValue?: string;
  sourceVersion: string;
  source: 'comparator+feed' | 'comparator' | 'offers-feed' | 'registry' | 'manual' | 'fallback';
  snapshotCreatedAt: string;
  updatedAt: string;
  expiresAt: string;
  isStale: boolean;
}

export interface OfferSnapshotCandidate {
  ctaMode: CtaDecisionMode;
  id: string;
  offerId?: string;
  categoryId?: string;
  calculatorId?: string;
  label: string;
  categoryLabel: string;
  canonicalUrl: string;
  internalTrackingUrl?: string;
  logoUrl?: string;
  displayBenefit: string;
  displayValue: string;
  displayCta: string;
  fitScore: number;
  fitReason: string;
  enabled: boolean;
}

export interface EndCardTimingSpec {
  bandLabel: '17-19s' | '20-24s' | '25-28s';
  preFinalBarDurationSec: number;
  endCardDurationSec: number;
  targetTotalSec: number;
}

export interface NewsItem {
  id: string;
  title: string;
  link: string;
  summary: string;
  category: BankierCategory | 'custom';
  publishedAt: string;
  source: 'bankier-rss' | 'finance-rss' | 'google-search' | 'manual';
  publisherName?: string;
  articleFacts?: string[];
  contentStatus?: 'full' | 'ai-enriched' | 'title-only';
  hasVerifiedNumbers?: boolean;
  topicRelevanceScore?: number;
  contentDensityScore?: number;
  finalNewsScore?: number;
  viralScore?: number;
  viralReason?: string;
  offerFit?: {
    score: number;
    status: 'strong' | 'possible' | 'informational';
    ctaMode?: CtaDecisionMode;
    offerCategory?: OfferCategory;
    offerTitle?: string;
    categoryId?: string;
    calculatorId?: string;
    canonicalUrl?: string;
    displayLabel?: string;
    sourceVersion?: string;
    reason: string;
  };
}

export interface AffiliateLinkMetrics {
  clicks: number;
  impressions: number;
  scriptUses: number;
  ctrPercent: number;
  dataSource: 'tracked' | 'estimated';
  lastEventAt?: string;
}

export interface AffiliateOffer {
  id: string;
  title: string;
  category: OfferCategory;
  categoryLabel: string;
  partnerDomain: string;
  targetUrl: string;
  keyBenefit: string;
  newsKeywords: string[];
  lastSyncedAt: string;
  sourceType: 'live-product' | 'live-scraped' | 'portal-category' | 'custom';
  enabled: boolean;
  logoUrl?: string;
  rrsoPercent?: number;
  bonusPln?: number;
  isPromoted?: boolean;
  isNew?: boolean;
  highlights?: string[];
  affiliateMetrics?: AffiliateLinkMetrics;
}

export interface OfferCatalogState {
  portalUrl: string;
  offers: AffiliateOffer[];
  lastSyncedAt: string;
  nextSyncAt: string;
  syncStatus: 'ok' | 'partial' | 'error';
  syncMessage: string;
  liveExtractedCount: number;
  newOffersCount?: number;
}

export interface GroundingSource {
  title: string;
  uri: string;
}

export interface StockSearchQueries {
  specific: string;
  metaphor: string;
  broad: string;
  polishQuery?: string;
}

export interface StockSceneClip {
  index: number;
  startSec: number;
  endSec: number;
  targetDurationSec: number;
  role: StockSceneRole;
  roleLabel: string;
  visualCriteriaPl: string;
  negativeExclusions: string[];
  stockSearchQueries: StockSearchQueries;
  onScreenText: string;
  voiceoverPl: string;
  estimatedSpeechSec: number;
  sourceLabel?: string;
}

export interface MatchedStockVideoClip {
  clipIndex: number;
  provider: 'pixabay' | 'pexels';
  providerVideoId: string;
  pageUrl: string;
  downloadUrl: string;
  previewImageUrl: string;
  localFilename: string;
  localPreviewUrl: string;
  width: number;
  height: number;
  durationSec: number;
  fileSizeBytes: number;
  authorName: string;
  queryUsed: string;
  matchConfidenceReason: string;
}

export interface StockMatchState {
  status: 'idle' | 'matching' | 'ready' | 'error';
  jobId?: string;
  clips: MatchedStockVideoClip[];
  warnings: string[];
  missingKeys?: Array<'PIXABAY_API_KEY' | 'PEXELS_API_KEY'>;
  error?: string;
  bundleDownloadUrl?: string;
}

export interface MatchedOfferResult {
  offerId: string;
  title: string;
  categoryLabel: string;
  targetUrl: string;
  canonicalUrl?: string;
  internalTrackingUrl?: string;
  ctaMode?: CtaDecisionMode;
  categoryId?: string;
  calculatorId?: string;
  displayValue?: string;
  displayBenefit?: string;
  displayCta?: string;
  snapshotId?: string;
  relevanceScore: number;
  relevanceReason: string;
  clip3BridgeLine: string;
  pinnedCommentText: string;
  logoUrl?: string;
  highlights?: string[];
}

export interface FailoverNotice {
  switchedFromLabel: string;
  activeKeyLabel: string;
  reason: string;
  contextSummary: string;
  switchedAt: string;
}

export interface GeminiModelCooldownInfo {
  model: string;
  scope: 'standard' | 'search';
  quotaKind: 'per_minute' | 'per_token' | 'per_day' | 'limit_zero' | 'auth' | 'quota';
  cooldownRemainingSec: number;
  message?: string;
}

export interface GeminiKeyQuotaSlotStatus {
  index: number;
  envName: string;
  label: string;
  keySuffix?: string;
  usedInWindow: number;
  maxRpm: number;
  status: 'ready' | 'throttled' | 'cooldown';
  windowResetInSec: number;
  cooldownRemainingSec: number;
  nextResetSec: number;
  lastError?: string;
  searchStatus?: 'ready' | 'cooldown';
  searchCooldownRemainingSec?: number;
  searchLastError?: string;
  modelCooldowns?: GeminiModelCooldownInfo[];
}

export interface GeminiQuotaStatusResponse {
  activeKeysCount: number;
  totalKeysCount: number;
  usedInWindowTotal: number;
  capacityTotal: number;
  queuedCount: number;
  isQueueRunning: boolean;
  windowSec: number;
  nextResetSec: number;
  keys: GeminiKeyQuotaSlotStatus[];
  serverTimeIso: string;
}

export interface AutomationPack12 {
  seoKeywords: string[];
  endScreenAndCards: {
    cardHookText: string;
    endScreenCta: string;
    pinnedComment: string;
  };
  thumbnailConcept: {
    visualMotif: string;
    overlayWords: string;
    contrastStyleNote: string;
  };
  blogPostOutline: {
    seoTitle: string;
    metaDescription: string;
    h2Sections: string[];
    shortDraftPl: string;
    ctaUrl: string;
  };
  playlistRecommendation: {
    playlistTitle: string;
    playlistDescription: string;
  };
  creatorCollabIdea: {
    partnerNiche: string;
    formatLabel: string;
    conceptSummary: string;
  };
  communityPrompt: {
    pinnedQuestion: string;
    pollOptions: string[];
  };
  consistencyBatchPlan: {
    batchVariants: string[];
    automationNextStep: string;
  };
}

export interface RetentionQaBareNumber {
  clipIndex: number;
  token: string;
  context: string;
}

export interface RetentionQaReport {
  passed: boolean;
  status: 'pass' | 'review' | 'blocked';
  ctaMode?: CtaDecisionMode;
  hookWordCount: number;
  hookHasNumericToken: boolean;
  hookHasConcreteSignal: boolean;
  hookFormula: CanonicalHookFormula | null;
  videoFormat: CanonicalVideoFormat | null;
  triggersCount: number;
  totalVoiceoverWords: number;
  wordBudgetLimit: number;
  hardWordBlockLimit: number;
  hasOpeningRedundancy: boolean;
  bareNumbers: RetentionQaBareNumber[];
  hasGenericCtaFiller: boolean;
  ctaHasDomain: boolean;
  ctaHasPayoff: boolean;
  errors: string[];
  warnings: string[];
}

export interface GeneratedScript {
  scriptTitle: string;
  sourceLabel: string;
  totalDurationSec: number;
  hookFormula?: CanonicalHookFormula;
  videoFormat?: CanonicalVideoFormat;
  retentionQa?: RetentionQaReport;
  hookAnalysis: {
    formulaUsed: Exclude<HookFormula, 'auto'>;
    formulaLabel: string;
    formatUsed: Exclude<VideoFormat, 'auto'>;
    formatLabel: string;
    hookText: string;
    wordCount: number;
    hasConcreteNumber: boolean;
    triggersUsed: string[];
    viralComplianceNote: string;
    hookAlternatives?: Array<{
      angleLabel: string;
      hookText: string;
      voiceoverOpening: string;
      wordCount: number;
    }>;
  };
  matchedOffer: MatchedOfferResult | null;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  offerCandidates?: OfferSnapshotCandidate[];
  sceneContinuity?: {
    environmentAnchor: string;
    subjectAndWardrobe: string;
    lightingAndColor: string;
    cameraStyle: string;
  };
  clips: StockSceneClip[];
  ctaAlternatives?: Array<{
    angleLabel: string;
    ctaOnScreenText: string;
    ctaVoiceoverPl: string;
    clip3BridgeLine: string;
  }>;
  fullVoiceoverPl: string;
  socialMeta: {
    tiktok: { caption: string; hashtags: string[] };
    youtubeShorts: { title: string; caption: string; hashtags: string[] };
    instagramReels: { caption: string; hashtags: string[] };
  };
  automationPack?: AutomationPack12;
  groundingSources: GroundingSource[];
  groundedFactsSummary: string;
  groundingStatus?: 'verified' | 'unavailable' | 'not_requested';
  failoverNotice?: FailoverNotice;
  conversionContext?: {
    comparatorBaseUrl: string;
    landingPath: string;
    sourceTag: string;
    recommendedCategory: string;
    articleTitle: string;
    ctaMode?: CtaDecisionMode;
    canonicalUrl?: string;
    categoryId?: string;
    calculatorId?: string;
    snapshotId?: string;
  };
}

export interface VisualAsset {
  id: string;
  url: string;
  previewUrl: string;
  mediaType: 'image' | 'video';
  sourceKind: 'offer_page' | 'bankier_article' | 'press_search' | 'local_upload';
  title: string;
  domain: string;
  aspectRatio?: '9:16';
  widthHint?: number;
  heightHint?: number;
  assignedClip: number | 'auto';
  selected: boolean;
}

export interface SelectedVisualAssetInput {
  title: string;
  mediaType: 'image' | 'video';
  sourceKind: 'offer_page' | 'bankier_article' | 'press_search' | 'local_upload';
  url: string;
  assignedClip: number | 'auto';
}

export interface SavedScriptEntry {
  id: string;
  createdAt: string;
  articleTitle: string;
  articleUrl?: string;
  script: GeneratedScript;
  attachedAssets: VisualAsset[];
  driveFolderId?: string;
  driveFolderUrl?: string;
  driveRootFolderUrl?: string;
  driveScriptUrl?: string;
  driveUploadedImages?: Array<{ name: string; fileId: string; webViewLink?: string }>;
  notebookId?: string;
  notebookUrl?: string;
  notebookTitle?: string;
  notebookSyncedAt?: string;
  notebookSourceCount?: number;
  notebookFallbackDocUrl?: string;
  stockJobId?: string;
  matchedStockClips?: MatchedStockVideoClip[];
  stockBundleDownloadUrl?: string;
  ttsResult?: GeneratedTtsResult;
  assembledVideo?: AssembledVideoResult;
}

export interface ScriptGenerationRequest {
  articleTitle: string;
  articleText: string;
  articleUrl?: string;
  articleCategory?: string;
  articleFacts?: string[];
  hookFormula: HookFormula;
  videoFormat: VideoFormat;
  sceneCountMode: SceneCountMode;
  offerMode: OfferIntegrationMode;
  lockedOfferId?: string;
  lockedCategoryId?: string;
  ctaModeOverride?: CtaDecisionMode;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  useSearchGrounding: boolean;
  selectedAssets?: SelectedVisualAssetInput[];
  systemPromptDirective?: string;
}

export type GeminiTtsVoice = 'Charon' | 'Kore' | 'Puck' | 'Fenrir' | 'Zephyr';

export interface GeneratedTtsClipAudio {
  clipIndex: number;
  filename: string;
  audioUrl: string;
  durationSec: number;
  text: string;
}

export interface GeneratedTtsResult {
  jobId: string;
  voice: GeminiTtsVoice;
  clips: GeneratedTtsClipAudio[];
  fullAudioUrl: string;
  totalDurationSec: number;
  isOneTake?: boolean;
  splitMode?: 'silence' | 'proportional' | 'single';
  ttsProvider?: 'elevenlabs' | 'gemini' | 'gemini-lite';
  ttsFallbackNotice?: string;
  speedAdjusted?: boolean;
  speedFactor?: number;
  locked?: boolean;
  rescuedDurationNote?: string;
  failoverNotice?: FailoverNotice;
}

export interface ScriptTtsState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  result?: GeneratedTtsResult;
  error?: string;
  isStale?: boolean;
}

export type VideoAssemblyQaStatus = 'pass' | 'review' | 'blocked';

export interface VideoAssemblyQaReport {
  status: VideoAssemblyQaStatus;
  warnings: string[];
  errors: string[];
  checks: {
    resolutionOk: boolean;
    durationOk: boolean;
    audioPresent: boolean;
    audioLevelOk: boolean;
    noBlackFrames: boolean;
    noDuplicateSentences: boolean;
    wordBudgetOk: boolean;
    audioVideoSynced?: boolean;
    noFreezeFrames?: boolean;
  };
  checkedAt: string;
}

export interface AssembledVideoResult {
  jobId: string;
  filename: string;
  videoUrl: string;
  durationSec: number;
  fileSizeBytes: number;
  width: number;
  height: number;
  clipCount: number;
  hasVoiceover: boolean;
  hasCaptions: boolean;
  renderedAt: string;
  qaReport?: VideoAssemblyQaReport;
  driveFileId?: string;
  driveWebViewLink?: string;
  driveFolderUrl?: string;
  driveMetadataFileId?: string;
  driveSyncedAt?: string;
}

export const BANKIER_CATEGORIES: ReadonlyArray<{
  id: BankierCategory;
  label: string;
  rssUrl: string;
}> = [
  {
    id: 'wiadomosci',
    label: 'Wiadomości',
    rssUrl: 'https://www.bankier.pl/rss/wiadomosci.xml',
  },
  {
    id: 'finanse',
    label: 'Finanse osobiste',
    rssUrl: 'https://www.bankier.pl/rss/finanse.xml',
  },
  {
    id: 'gielda',
    label: 'Giełda',
    rssUrl: 'https://www.bankier.pl/rss/gielda.xml',
  },
  {
    id: 'waluty',
    label: 'Waluty',
    rssUrl: 'https://www.bankier.pl/rss/waluty.xml',
  },
  {
    id: 'firma',
    label: 'Firma',
    rssUrl: 'https://www.bankier.pl/rss/firma.xml',
  },
] as const;

export const HOOK_FORMULAS: ReadonlyArray<{
  id: HookFormula;
  label: string;
  hint: string;
}> = [
  { id: 'auto', label: 'Automatyczny dobór (AI)', hint: 'Dobierz najskuteczniejszy typ do newsa' },
  { id: 'contrarian', label: 'Contrarian Claim', hint: 'Przeciwstawne twierdzenie łamiące schemat' },
  { id: 'mistake_warning', label: 'Mistake Warning', hint: 'Ostrzeżenie przed stratą ("Stop!")' },
  { id: 'list_tease', label: 'List Tease / Ranking', hint: 'Zapowiedź listy lub rankingu (#1)' },
] as const;

export const VIDEO_FORMATS: ReadonlyArray<{
  id: VideoFormat;
  label: string;
}> = [
  { id: 'auto', label: 'Automatyczny format (AI)' },
  { id: 'edukacja_rozrywka', label: 'Edukacja + rozrywka' },
  { id: 'ostrzezenie_przed_bledem', label: 'Ostrzeżenie przed błędem' },
  { id: 'ranking_porownanie', label: 'Ranking / porównanie' },
  { id: 'przed_po', label: 'Przed / po (transformacja)' },
  { id: 'obalanie_mitu', label: 'Obalanie mitu' },
] as const;

export const SCENE_COUNT_MODES: ReadonlyArray<{
  id: SceneCountMode;
  label: string;
  hint: string;
}> = [
  { id: '8', label: '8 scen (standard dynamiczny)', hint: 'Zalecane · szybkie cięcia co ~2,3–3,2 s' },
  { id: 'auto', label: 'Auto 8 scen (AI)', hint: 'Standard dynamiczny · fallback tylko wyjątkowo' },
  { id: '4-5', label: '4–5 scen (zwięźle)', hint: 'Optymalnie ~20 s · dłuższe ujęcia' },
  { id: '6-8', label: '6–8 scen (dynamika)', hint: '20–28 s · szybkie cięcia co ~2,8 s' },
] as const;
