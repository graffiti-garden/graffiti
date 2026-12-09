import type { Graffiti } from "@graffiti-garden/api";
import { GraffitiErrorNotFound } from "@graffiti-garden/api";
import type { DecentralizedIdentifiers } from "../../1-services/index.js";

// Handles used a fixed method
const HANDLE_DID_PREFIX = "did:web:";

export class Handles {
  constructor(
    protected readonly services: { dids: DecentralizedIdentifiers },
  ) {}

  actorToHandle: Graffiti["actorToHandle"] = async (actor) => {
    const actorDocument = await this.services.dids.resolve(actor);

    const handleDid = actorDocument.alsoKnownAs?.find((alias) =>
      alias.startsWith(HANDLE_DID_PREFIX),
    );
    if (!handleDid) {
      throw new GraffitiErrorNotFound(
        `Handle for actor DID ${actor} not found`,
      );
    }
    const handle = handleDid.slice(HANDLE_DID_PREFIX.length);

    const handleDocument = await this.services.dids.resolve(handleDid);
    if (
      !handleDocument.alsoKnownAs ||
      !handleDocument.alsoKnownAs.includes(actor)
    ) {
      throw new Error(`Handle ${handle} does not match actor ${actor}`);
    }

    return handle;
  };

  handleToActor: Graffiti["handleToActor"] = async (handle) => {
    const handleDid = `${HANDLE_DID_PREFIX}${handle}`;
    const handleDocument = await this.services.dids.resolve(handleDid);

    const actor = handleDocument.alsoKnownAs?.at(0);
    if (!actor) {
      throw new GraffitiErrorNotFound(
        `Actor for handle DID ${handleDid} not found`,
      );
    }

    const actorDocument = await this.services.dids.resolve(actor);
    if (
      !actorDocument.alsoKnownAs ||
      !actorDocument.alsoKnownAs.includes(handleDid)
    ) {
      throw new Error(`Actor ${actor} does not match handle ${handle}`);
    }

    return actor;
  };
}
