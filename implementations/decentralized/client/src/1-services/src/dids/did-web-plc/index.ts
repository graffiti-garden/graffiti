import type { DecentralizedIdentifiers as DIDs } from "../../../index.js";
import { Resolver, type DIDDocument, type ResolverRegistry } from "did-resolver";
import { getResolver as plcResolver } from "plc-did-resolver";
import { getResolver as webResolver } from "web-did-resolver";

// Endpoint rotations keep the old endpoint alive for a day. A normal TTL lets
// clients learn the replacement without bypassing the cache on storage errors.
const DID_CACHE_TTL_MS = 60 * 60 * 1000;
const DID_FAILURE_TTL_MS = 1_000;

export class DecentralizedIdentifiers implements DIDs {
  protected readonly methods: Record<string, unknown> = {
    ...plcResolver(),
    ...webResolver(),
  };

  protected readonly resolver = new Resolver(
    this.methods as unknown as ResolverRegistry,
    { cache: false },
  );

  private readonly resolutions = new Map<
    string,
    { result: Promise<DIDDocument>; expiresAt: number }
  >();

  private async lookup(did: string): Promise<DIDDocument> {
    const { didDocument, didResolutionMetadata } = await this.resolver.resolve(did);
    // Some resolvers return a document alongside a validation error.
    // An unavailable document can also be a temporary network failure.
    if (!didDocument) throw new Error(`DID unavailable: ${did}`);
    if (didResolutionMetadata.error || didDocument.id !== did)
      throw new Error(`Invalid DID document for ${did}`);
    return didDocument;
  }

  async resolve(did: string): Promise<DIDDocument> {
    const cached = this.resolutions.get(did);
    if (cached && cached.expiresAt > Date.now()) return cached.result;

    if (!Object.keys(this.methods).some((method) => did.startsWith(`did:${method}:`)))
      throw new Error(`Unrecognized DID method: ${did}`);

    // Share the outstanding request. Both lifetimes start when it settles.
    const entry = { result: this.lookup(did), expiresAt: Infinity };
    this.resolutions.set(did, entry);
    // A burst of messages from an unavailable author needs only one lookup.
    let ttl = DID_FAILURE_TTL_MS;
    try {
      const document = await entry.result;
      ttl = DID_CACHE_TTL_MS;
      return document;
    } finally {
      // Release entries even for authors we never look up again. If the tab
      // was asleep, a new lookup may have already replaced this one.
      entry.expiresAt = Date.now() + ttl;
      setTimeout(() => {
        if (this.resolutions.get(did) === entry) this.resolutions.delete(did);
      }, ttl).unref?.();
    }
  }
}
