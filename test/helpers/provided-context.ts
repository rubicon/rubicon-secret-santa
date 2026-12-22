// SPDX-License-Identifier: AGPL-3.0-only
/** One RS256 test signing key: the private half signs tokens, the public half is served as Access certs. */
export interface TestSigningKey {
  kid: string;
  privateJwk: JsonWebKey;
  publicJwk: JsonWebKey;
}

declare module "vitest" {
  interface ProvidedContext {
    /** Generated once per run by test/global-setup.ts. */
    accessKeys: { k1: TestSigningKey; k2: TestSigningKey };
  }
}
