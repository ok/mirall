// Why this installation stopped writing its identity's records: another installation running the
// same identity was seen, or one of those records was found already split between two of them.
export const TWIN_REASON = Object.freeze({
  SEEN: 'seen',
  SPLIT: 'split',
})

export const TWIN_REASONS = Object.freeze(Object.values(TWIN_REASON))
