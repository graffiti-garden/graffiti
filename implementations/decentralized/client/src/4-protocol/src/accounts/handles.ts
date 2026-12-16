import type { Graffiti } from "@graffiti-garden/api";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import type { DecentralizedIdentifiers } from "../../../1-services/index.js";

// Handles used a fixed method
const HANDLE_DID_PREFIX = "did:web:";

export class Handles {
  constructor(protected readonly services: { dids: DecentralizedIdentifiers }) {}

  // Handle lookups report missing identities through the Graffiti API.
  private async aliasesOf(did: string) {
    try {
      const document = await this.services.dids.resolve(did);
      return document.alsoKnownAs ?? [];
    } catch (cause) {
      const error = new GraffitiErrorNotFound(`Could not resolve ${did}`);
      error.cause = cause;
      throw error;
    }
  }

  actorToHandle: Graffiti["actorToHandle"] = async (actor) => {
    const aliases = await this.aliasesOf(actor);
    const handleDid = aliases.find((alias) => alias.startsWith(HANDLE_DID_PREFIX));
    if (!handleDid) {
      throw new GraffitiErrorNotFound(`Handle for actor DID ${actor} not found`);
    }
    const handle = handleDid.slice(HANDLE_DID_PREFIX.length);

    if (!(await this.aliasesOf(handleDid)).includes(actor)) {
      throw new Error(`Handle ${handle} does not match actor ${actor}`);
    }

    return handle;
  };

  handleToActor: Graffiti["handleToActor"] = async (handle) => {
    const handleDid = `${HANDLE_DID_PREFIX}${handle}`;
    const [actor] = await this.aliasesOf(handleDid);
    if (!actor) {
      throw new GraffitiErrorNotFound(`Actor for handle DID ${handleDid} not found`);
    }

    if (!(await this.aliasesOf(actor)).includes(handleDid)) {
      throw new Error(`Actor ${actor} does not match handle ${handle}`);
    }

    return actor;
  };
}
