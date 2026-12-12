import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import {
  GraffitiDecentralized as GraffitiDecentralized_,
  type GraffitiDecentralizedOptions,
  type GraffitiDecentralizedPreparedPost,
} from "./3-protocol/5-graffiti";

export type { GraffitiDecentralizedOptions, GraffitiDecentralizedPreparedPost };

/**
 * A decentralized implementation of the
 * [Graffiti API](https://api.graffiti.garden/classes/Graffiti.html).
 */
export class GraffitiDecentralized extends GraffitiRuntimeTypes {
  readonly preparePost: GraffitiDecentralized_["preparePost"];
  readonly postPrepared: GraffitiDecentralized_["postPrepared"];

  constructor(options?: GraffitiDecentralizedOptions) {
    const graffiti = new GraffitiDecentralized_(options);
    super(graffiti);
    this.preparePost = graffiti.preparePost;
    this.postPrepared = graffiti.postPrepared;
  }
}
