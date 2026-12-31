import type {
  ChannelComplianceMeta,
  M2mLinkGateResult,
  RssOfferLinkRecord,
} from '../src/types.ts';
import { isValidOfferLinkRecord } from './rssOfferLinker.ts';

export const RF24_CANONICAL_ORIGIN = 'https://raport-finansowy24.pl';
export const ALLOWED_RF24_HOSTS = new Set<string>([
  'raport-finansowy24.pl',
  'www.raport-finansowy24.pl',
]);
export const ALLOWED_PARTNER_HOSTS = new Set<string>([
  'toomasz-money.oferty-kredytowe.pl',
]);
const URL_IN_TEXT_RE = /https?:\/\/[^\s<>)"'\]}]+/gi;

export function sanitizeHttpsUrl(
  rawUrl: unknown,
  allowedHosts: ReadonlySet<string>,
): { valid: boolean; url: string | null; host: string | null; reason: string | null } {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { valid: false, url: null, host: null, reason: 'Brak adresu URL.' };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 500) {
    return { valid: false, url: null, host: null, reason: 'URL przekracza limit 500 znaków.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, url: null, host: null, reason: 'Nieprawidłowy format URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, url: null, host: null, reason: 'Wymagany protokół https://.' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, url: null, host: null, reason: 'URL nie może zawierać poświadczeń.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    return {
      valid: false,
      url: null,
      host,
      reason: `Host "${host}" nie znajduje się na liście dozwolonych domen M2M.`,
    };
  }
  return { valid: true, url: parsed.toString(), host, reason: null };
}

/**
 * Enforces raport-finansowy24.pl as the default canonical M2M gate.
 * Partner domain URLs (toomasz-money.oferty-kredytowe.pl) are permitted ONLY when
 * backed by an approved_auto offerLink with explicit affiliate disclosure.
 */
export function resolveM2mOfferLink(params: {
  rawOfferUrl?: unknown;
  ctaMode?: string | null;
  offerLink?: unknown;
}): M2mLinkGateResult {
  const validOfferLink: RssOfferLinkRecord | null = isValidOfferLinkRecord(params.offerLink)
    ? params.offerLink
    : null;
  const effectiveCtaMode =
    validOfferLink?.cta_mode ||
    (typeof params.ctaMode === 'string' && params.ctaMode.trim()
      ? params.ctaMode.trim()
      : null);

  if (effectiveCtaMode === 'neutral_cta') {
    return {
      offerUrl: null,
      rawOfferUrl: typeof params.rawOfferUrl === 'string' ? params.rawOfferUrl.trim() || null : null,
      host: null,
      gateAction: 'stripped_neutral',
      gateReason: 'Tryb neutral_cta — link komercyjny usunięty z eksportu M2M.',
    };
  }

  const isPartnerApproved = Boolean(
    validOfferLink &&
      validOfferLink.cta_mode === 'product_card' &&
      validOfferLink.validation_status === 'approved_auto' &&
      validOfferLink.commercial_block?.affiliate_disclosure,
  );

  const candidateUrl =
    (typeof params.rawOfferUrl === 'string' && params.rawOfferUrl.trim()) ||
    validOfferLink?.commercial_block?.url ||
    validOfferLink?.url ||
    '';

  if (!candidateUrl) {
    return {
      offerUrl: RF24_CANONICAL_ORIGIN,
      rawOfferUrl: null,
      host: 'raport-finansowy24.pl',
      gateAction: 'fallback_to_rf24_portal',
      gateReason: 'Brak zweryfikowanego linku oferty — użyto domyślnej bramki raport-finansowy24.pl.',
    };
  }

  const rf24Check = sanitizeHttpsUrl(candidateUrl, ALLOWED_RF24_HOSTS);
  if (rf24Check.valid && rf24Check.url) {
    return {
      offerUrl: rf24Check.url,
      rawOfferUrl: candidateUrl,
      host: rf24Check.host,
      gateAction: 'allowed_rf24',
      gateReason: null,
    };
  }

  const partnerCheck = sanitizeHttpsUrl(candidateUrl, ALLOWED_PARTNER_HOSTS);
  if (partnerCheck.valid && partnerCheck.url) {
    if (isPartnerApproved) {
      return {
        offerUrl: partnerCheck.url,
        rawOfferUrl: candidateUrl,
        host: partnerCheck.host,
        gateAction: 'allowed_partner_approved',
        gateReason: null,
      };
    }
    return {
      offerUrl: RF24_CANONICAL_ORIGIN,
      rawOfferUrl: candidateUrl,
      host: 'raport-finansowy24.pl',
      gateAction: 'fallback_to_rf24_portal',
      gateReason:
        'Link partnerski nie ma zatwierdzonego statusu approved_auto z jawną afiliacją — przekierowano na bramkę raport-finansowy24.pl.',
    };
  }

  return {
    offerUrl: RF24_CANONICAL_ORIGIN,
    rawOfferUrl: candidateUrl,
    host: 'raport-finansowy24.pl',
    gateAction: 'fallback_to_rf24_portal',
    gateReason: rf24Check.reason || 'Nieznany lub niebezpieczny link — przekierowano na raport-finansowy24.pl.',
  };
}

/**
 * Strips any unapproved external URLs from pinnedComment while preserving
 * https://raport-finansowy24.pl and approved partner links.
 */
export function sanitizePinnedCommentUrls(params: {
  pinnedComment: unknown;
  allowPartnerHost: boolean;
}): string | null {
  if (typeof params.pinnedComment !== 'string' || !params.pinnedComment.trim()) {
    return null;
  }
  const allowedHosts = params.allowPartnerHost
    ? new Set<string>([...ALLOWED_RF24_HOSTS, ...ALLOWED_PARTNER_HOSTS])
    : ALLOWED_RF24_HOSTS;
  const cleaned = params.pinnedComment
    .trim()
    .slice(0, 1000)
    .replace(URL_IN_TEXT_RE, (match) => {
      const check = sanitizeHttpsUrl(match, allowedHosts);
      return check.valid && check.url ? check.url : RF24_CANONICAL_ORIGIN;
    });
  return cleaned;
}

/**
 * Computes explicit per-channel publish compliance flags so downstream publishers
 * cannot auto-post unverified, undisclosed, or domain-CTA creatives to TikTok without review.
 */
export function buildChannelComplianceMeta(params: {
  offerUrl?: string | null;
  ctaMode?: string | null;
  offerLink?: unknown;
  affiliateDisclosure?: string | null;
}): ChannelComplianceMeta {
  const validOfferLink: RssOfferLinkRecord | null = isValidOfferLinkRecord(params.offerLink)
    ? params.offerLink
    : null;
  const ctaMode = validOfferLink?.cta_mode || params.ctaMode || null;
  const validationStatus = validOfferLink?.validation_status || null;
  const disclosure =
    validOfferLink?.commercial_block?.affiliate_disclosure ??
    (typeof params.affiliateDisclosure === 'string' && params.affiliateDisclosure.trim()
      ? params.affiliateDisclosure.trim()
      : null);

  const hasAffiliateOffer =
    ctaMode === 'product_card' ||
    Boolean(
      typeof params.offerUrl === 'string' &&
        sanitizeHttpsUrl(params.offerUrl, ALLOWED_PARTNER_HOSTS).valid,
    );
  const hasExternalDomainCta = Boolean(
    hasAffiliateOffer ||
      (typeof params.offerUrl === 'string' &&
        sanitizeHttpsUrl(params.offerUrl, new Set([...ALLOWED_RF24_HOSTS, ...ALLOWED_PARTNER_HOSTS])).valid),
  );
  const affiliateDisclosureRequired = hasAffiliateOffer;
  const affiliateDisclosurePresent = Boolean(disclosure);

  const blockingReasons: string[] = [];
  if (validationStatus === 'blocked_missing_source') {
    blockingReasons.push('Brak zweryfikowanego source_url artykułu RSS.');
  }
  if (validationStatus === 'requires_confirmation' || validOfferLink?.requires_human_confirmation) {
    blockingReasons.push('Dopasowanie oferty wymaga ręcznego potwierdzenia operatora (60–79 pkt).');
  }
  if (affiliateDisclosureRequired && !affiliateDisclosurePresent) {
    blockingReasons.push('Brak jawnego oznaczenia afiliacji dla oferty produktowej.');
  }

  const hardBlockedAllChannels = blockingReasons.length > 0;
  const tiktokDomainBlockReason =
    !hardBlockedAllChannels && hasExternalDomainCta
      ? 'TikTok: wymagana ręczna akceptacja dla kreacji z domeną lub linkiem CTA.'
      : null;

  return {
    autoPublishAllowed: !hardBlockedAllChannels && !tiktokDomainBlockReason,
    requiresManualReview: hardBlockedAllChannels || Boolean(tiktokDomainBlockReason),
    hasExternalDomainCta,
    hasAffiliateOffer,
    affiliateDisclosureRequired,
    affiliateDisclosurePresent,
    blockingReasons,
    channels: {
      tiktok: {
        autoPublishAllowed: !hardBlockedAllChannels && !tiktokDomainBlockReason,
        reason: hardBlockedAllChannels ? blockingReasons[0] : tiktokDomainBlockReason,
      },
      youtubeShorts: {
        autoPublishAllowed: !hardBlockedAllChannels,
        reason: hardBlockedAllChannels ? blockingReasons[0] : null,
      },
      instagramReels: {
        autoPublishAllowed: !hardBlockedAllChannels,
        reason: hardBlockedAllChannels ? blockingReasons[0] : null,
      },
    },
  };
}
