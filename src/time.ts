/**
 * Captures the real host Date constructor at module load time BEFORE any user
 * game adapter can freeze or monkey-patch `globalThis.Date` for determinism.
 */
const RealDate = globalThis.Date;

export function realNowIso(): string {
  return new RealDate().toISOString();
}
