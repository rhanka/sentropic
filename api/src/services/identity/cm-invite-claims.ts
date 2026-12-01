// Release A lot A2: bind a hashed browser pre-cookie to an offer generation.
// Only the pre-cookie hash is stored; the cookie itself never touches the DB.

export interface InviteClaimBinding {
  readonly offerId: string;
  readonly email: string;
  readonly preCookieHash: string;
  readonly generation: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX = /^[0-9a-f]{64}$/i;

export const bindClaimToOffer = (input: {
  readonly offerId: string;
  readonly email: string;
  readonly preCookieHash: string;
  readonly generation: number;
}): InviteClaimBinding => {
  if (!UUID.test(input.offerId)) throw new Error('invalid_offer_id');
  const email = input.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes('@')) throw new Error('invalid_email');
  if (!SHA256_HEX.test(input.preCookieHash)) throw new Error('invalid_pre_cookie');
  if (!Number.isInteger(input.generation) || input.generation < 1) throw new Error('invalid_generation');
  return { offerId: input.offerId, email, preCookieHash: input.preCookieHash.toLowerCase(), generation: input.generation };
};
