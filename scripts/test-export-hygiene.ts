import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  ALLOWED_PARTNER_HOSTS,
  ALLOWED_RF24_HOSTS,
  buildChannelComplianceMeta,
  resolveM2mOfferLink,
  RF24_CANONICAL_ORIGIN,
  sanitizeHttpsUrl,
  sanitizePinnedCommentUrls,
} from '../server/exportHygiene.ts';
import { getJobDir, readPublisherMeta, savePublisherMeta } from '../server/videoAssembly.ts';
import type { RssOfferLinkRecord } from '../src/types.ts';

function makeOfferLink(overrides: Partial<RssOfferLinkRecord>): RssOfferLinkRecord {
  return {
    source_url: 'https://www.bankier.pl/wiadomosc/test-123.html',
    topic_tag: 'lokata_oszczednosci',
    offer_id: 'offer-1',
    bank: 'Bank Testowy',
    product: 'Lokata Testowa',
    category: 'lokata-oszczednosci',
    url: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
    offer_updated_at: new Date().toISOString(),
    match_score: 88,
    threshold_applied: 80,
    validation_status: 'approved_auto',
    validation_reason: 'Pewne i aktualne dopasowanie.',
    cta_mode: 'product_card',
    requires_human_confirmation: false,
    confirmed_by_user: false,
    editorial_facts: {
      source_url: 'https://www.bankier.pl/wiadomosc/test-123.html',
      topic_tag: 'lokata_oszczednosci',
      facts: [],
    },
    commercial_block: {
      mode: 'product_card',
      offer_id: 'offer-1',
      bank: 'Bank Testowy',
      product: 'Lokata Testowa',
      url: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
      placement: 'end_card_and_metadata_only',
      affiliate_disclosure: 'Link partnerski (afiliacja).',
      pinned_comment_notice: 'Sprawdź ofertę — Link partnerski (afiliacja).',
      metadata_note: 'Test',
    },
    source_version: 'test',
    linked_at: new Date().toISOString(),
    ...overrides,
  };
}

function main() {
  // 1. Strict HTTPS & hostname allowlist checks
  assert.equal(sanitizeHttpsUrl('http://raport-finansowy24.pl/kalkulator-zus', ALLOWED_RF24_HOSTS).valid, false);
  assert.equal(sanitizeHttpsUrl('https://evil-raport-finansowy24.pl/x', ALLOWED_RF24_HOSTS).valid, false);
  assert.equal(sanitizeHttpsUrl('https://user:pass@raport-finansowy24.pl/x', ALLOWED_RF24_HOSTS).valid, false);
  assert.equal(sanitizeHttpsUrl('https://raport-finansowy24.pl/kalkulator-zus', ALLOWED_RF24_HOSTS).valid, true);
  assert.equal(sanitizeHttpsUrl('https://toomasz-money.oferty-kredytowe.pl/oferta', ALLOWED_PARTNER_HOSTS).valid, true);

  // 2. M2M link gate behavior
  const approvedPartnerLink = resolveM2mOfferLink({
    rawOfferUrl: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
    ctaMode: 'product_card',
    offerLink: makeOfferLink({}),
  });
  assert.equal(approvedPartnerLink.gateAction, 'allowed_partner_approved');
  assert.equal(approvedPartnerLink.offerUrl, 'https://toomasz-money.oferty-kredytowe.pl/lokata-test');

  const unapprovedPartnerLink = resolveM2mOfferLink({
    rawOfferUrl: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
    ctaMode: 'product_card',
    offerLink: makeOfferLink({
      validation_status: 'requires_confirmation',
      requires_human_confirmation: true,
    }),
  });
  assert.equal(unapprovedPartnerLink.gateAction, 'fallback_to_rf24_portal');
  assert.equal(unapprovedPartnerLink.offerUrl, RF24_CANONICAL_ORIGIN);

  const foreignLink = resolveM2mOfferLink({
    rawOfferUrl: 'https://phishing.example.com/scam',
    ctaMode: 'category_or_calculator_card',
    offerLink: null,
  });
  assert.equal(foreignLink.gateAction, 'fallback_to_rf24_portal');
  assert.equal(foreignLink.offerUrl, RF24_CANONICAL_ORIGIN);

  const neutralLink = resolveM2mOfferLink({
    rawOfferUrl: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
    ctaMode: 'neutral_cta',
    offerLink: makeOfferLink({ cta_mode: 'neutral_cta', validation_status: 'fallback_neutral' }),
  });
  assert.equal(neutralLink.gateAction, 'stripped_neutral');
  assert.equal(neutralLink.offerUrl, null);

  // 3. Pinned comment URL sanitization
  const cleanedComment = sanitizePinnedCommentUrls({
    pinnedComment: 'Porównaj tutaj: https://phishing.example.com/x lub https://raport-finansowy24.pl/kalkulator-pit',
    allowPartnerHost: false,
  });
  assert.ok(cleanedComment);
  assert.ok(!cleanedComment.includes('phishing.example.com'), 'Unapproved host must be stripped');
  assert.ok(cleanedComment.includes('https://raport-finansowy24.pl/kalkulator-pit'), 'RF24 link must remain');

  // 4. Channel compliance flags
  const partnerCompliance = buildChannelComplianceMeta({
    offerUrl: 'https://toomasz-money.oferty-kredytowe.pl/lokata-test',
    ctaMode: 'product_card',
    offerLink: makeOfferLink({}),
  });
  assert.equal(partnerCompliance.hasExternalDomainCta, true);
  assert.equal(partnerCompliance.hasAffiliateOffer, true);
  assert.equal(partnerCompliance.channels.tiktok.autoPublishAllowed, false, 'TikTok must require manual review for domain/affiliate CTA');
  assert.equal(partnerCompliance.channels.youtubeShorts.autoPublishAllowed, true);
  assert.equal(partnerCompliance.channels.instagramReels.autoPublishAllowed, true);
  assert.equal(partnerCompliance.autoPublishAllowed, false);

  const unconfirmedCompliance = buildChannelComplianceMeta({
    offerUrl: RF24_CANONICAL_ORIGIN,
    ctaMode: 'category_or_calculator_card',
    offerLink: makeOfferLink({
      validation_status: 'requires_confirmation',
      requires_human_confirmation: true,
      cta_mode: 'category_or_calculator_card',
    }),
  });
  assert.equal(unconfirmedCompliance.channels.tiktok.autoPublishAllowed, false);
  assert.equal(unconfirmedCompliance.channels.youtubeShorts.autoPublishAllowed, false);
  assert.equal(unconfirmedCompliance.channels.instagramReels.autoPublishAllowed, false);
  assert.ok(unconfirmedCompliance.blockingReasons.length > 0);

  const neutralCompliance = buildChannelComplianceMeta({
    offerUrl: null,
    ctaMode: 'neutral_cta',
    offerLink: null,
  });
  assert.equal(neutralCompliance.autoPublishAllowed, true);
  assert.equal(neutralCompliance.requiresManualReview, false);
  assert.equal(neutralCompliance.channels.tiktok.autoPublishAllowed, true);

  // 5. Publisher meta persistence round-trip with metrics + compliance
  const tempJobId = `test_hygiene_${Date.now()}`;
  const tempJobDir = getJobDir(tempJobId);
  try {
    savePublisherMeta(
      tempJobId,
      {
        offerUrl: approvedPartnerLink.offerUrl,
        offerUrlGateAction: approvedPartnerLink.gateAction,
        channelCompliance: partnerCompliance,
        metrics: {
          renderDurationMs: 12450,
          ttsCharactersCount: 412,
          ttsProvider: 'elevenlabs',
          ttsCacheHit: true,
          ttsDurationSec: 21.4,
          videoDurationSec: 22.0,
          fileSizeBytes: 5_242_880,
          recordedAt: new Date().toISOString(),
        },
      },
      true,
    );
    const loaded = readPublisherMeta(tempJobId);
    assert.ok(loaded);
    assert.equal(loaded.offerUrlGateAction, 'allowed_partner_approved');
    assert.equal(loaded.metrics?.renderDurationMs, 12450);
    assert.equal(loaded.metrics?.ttsCharactersCount, 412);
    assert.equal(loaded.metrics?.ttsCacheHit, true);
  } finally {
    fs.rmSync(tempJobDir, { recursive: true, force: true });
  }

  console.log('OK: test-export-hygiene passed all assertions');
}

main();
