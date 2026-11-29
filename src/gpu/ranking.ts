import type { GpuOffer } from "./types.js";

export interface OfferScoreParts {
  download: number;
  reliability: number;
  price: number;
}

export interface RankedGpuOffer extends GpuOffer {
  score: number;
  scoreParts: OfferScoreParts;
}

export const OFFER_WEIGHTS = {
  download: 0.5,
  reliability: 0.25,
  price: 0.25,
} as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalise(value: number, min: number, max: number): number {
  return max > min ? (value - min) / (max - min) : 1;
}

/**
 * Rank offers by download speed (50%), reliability (25%), and price (25%).
 *
 * The three parts are normalised within the candidate set so a fast host is not
 * ignored just because it is not the absolute cheapest. Missing download or
 * reliability values score 0, so an incomplete offer cannot win by accident.
 * Price is inverted: the cheapest candidate scores 1.
 */
export function rankOffers(
  offers: GpuOffer[],
  options: { maxHourlyPrice?: number | null } = {},
): RankedGpuOffer[] {
  const candidates = offers.filter((offer) =>
    Number.isFinite(offer.hourlyUsd)
    && offer.hourlyUsd >= 0
    && (options.maxHourlyPrice === null || options.maxHourlyPrice === undefined || offer.hourlyUsd <= options.maxHourlyPrice),
  );
  if (!candidates.length) return [];

  const downloads = candidates.map((offer) => offer.inetDownMbps ?? 0);
  const prices = candidates.map((offer) => offer.hourlyUsd);
  const minDownload = Math.min(...downloads);
  const maxDownload = Math.max(...downloads);
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);

  return candidates
    .map((offer): RankedGpuOffer => {
      const download = offer.inetDownMbps ?? 0;
      const reliability = clamp(offer.reliability ?? 0, 0, 1);
      const downloadScore = normalise(download, minDownload, maxDownload);
      const priceScore = 1 - normalise(offer.hourlyUsd, minPrice, maxPrice);
      const score = OFFER_WEIGHTS.download * downloadScore
        + OFFER_WEIGHTS.reliability * reliability
        + OFFER_WEIGHTS.price * priceScore;
      return {
        ...offer,
        score: Number(score.toFixed(6)),
        scoreParts: {
          download: Number(downloadScore.toFixed(6)),
          reliability: Number(reliability.toFixed(6)),
          price: Number(priceScore.toFixed(6)),
        },
      };
    })
    .sort((left, right) =>
      right.score - left.score
      || (right.reliability ?? 0) - (left.reliability ?? 0)
      || left.hourlyUsd - right.hourlyUsd
      || (right.inetDownMbps ?? 0) - (left.inetDownMbps ?? 0)
      || left.id.localeCompare(right.id));
}
