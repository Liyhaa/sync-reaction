export function toVideoTime(match, referenceTime) {
  const ratio = match.rateRatio || 1;
  const anchor = match.anchorTime || 0;
  return anchor + match.offset + (referenceTime - anchor) * ratio;
}

export function toReferenceTime(match, videoTime) {
  const ratio = match.rateRatio || 1;
  const anchor = match.anchorTime || 0;
  return anchor + (videoTime - anchor - match.offset) / ratio;
}

export function matchedRate(match, referenceRate) {
  return Math.max(0.25, Math.min(4, referenceRate * (match.rateRatio || 1)));
}
