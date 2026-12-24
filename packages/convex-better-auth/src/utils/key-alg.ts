// Better Auth's jwt plugin (getKeyAlg, 1.7.31) reads the algorithm of a key
// saved before the alg column from the key itself: its curve, and RS256 for
// RSA keys unless the configured algorithm is PS256. Better Auth doesn't
// export it. Rows come with the key in publicKey, the JWKS endpoint returns
// the public JWK itself.
const ALG_BY_CURVE: Record<string, string> = {
  Ed25519: "EdDSA",
  "P-256": "ES256",
  "P-521": "ES512",
};

export type KeyWithAlg = {
  alg?: string | null;
  publicKey?: string;
  kty?: string;
  crv?: string;
};

export const getKeyAlg = (key: KeyWithAlg, configuredAlg: string) => {
  if (key.alg) {
    return key.alg;
  }
  const jwk = (
    typeof key.publicKey === "string" ? JSON.parse(key.publicKey) : key
  ) as { kty?: string; crv?: string };
  if (jwk.kty === "RSA") {
    return configuredAlg === "RS256" || configuredAlg === "PS256"
      ? configuredAlg
      : "RS256";
  }
  return (jwk.crv ? ALG_BY_CURVE[jwk.crv] : undefined) ?? configuredAlg;
};
