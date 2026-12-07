import type { Graffiti, JSONSchema } from "@graffiti-garden/api";
import { GraffitiRuntimeTypes } from "@graffiti-garden/wrapper-runtime-types";
import { GraffitiLocalIdentity } from "./identity";
import { GraffitiLocalObjects, type GraffitiLocalOptions } from "./objects";
import { GraffitiLocalMedia } from "./media";

export type { GraffitiLocalOptions };

/**
 * A local implementation of the [Graffiti API](https://api.graffiti.garden/classes/Graffiti.html)
 * based on [PouchDB](https://pouchdb.com/). PouchDb will automatically persist data in a local
 * database, either in the browser or in Node.js.
 * It can also be configured to work with an external [CouchDB](https://couchdb.apache.org/) server,
 * although using it with a remote server will not be secure.
 */
export class GraffitiLocal extends GraffitiRuntimeTypes {
  readonly preparePost: GraffitiLocalObjects["preparePost"];
  readonly postPrepared: GraffitiLocalObjects["postPrepared"];

  constructor(options?: GraffitiLocalOptions) {
    const graffiti = new GraffitiLocal_(options);
    super(graffiti);
    this.preparePost = graffiti.preparePost;
    this.postPrepared = graffiti.postPrepared;
  }
}

class GraffitiLocal_ implements Graffiti {
  protected graffitiLocalIdentity = new GraffitiLocalIdentity();
  login = this.graffitiLocalIdentity.login.bind(this.graffitiLocalIdentity);
  logout = this.graffitiLocalIdentity.logout.bind(this.graffitiLocalIdentity);
  handleToActor = this.graffitiLocalIdentity.handleToActor.bind(
    this.graffitiLocalIdentity,
  );
  actorToHandle = this.graffitiLocalIdentity.actorToHandle.bind(
    this.graffitiLocalIdentity,
  );
  sessionEvents = this.graffitiLocalIdentity.sessionEvents;

  protected graffitiLocalObjects: GraffitiLocalObjects;
  post: Graffiti["post"];
  preparePost: GraffitiLocalObjects["preparePost"];
  postPrepared: GraffitiLocalObjects["postPrepared"];
  get: Graffiti["get"];
  delete: Graffiti["delete"];
  /** Local writes have reached their storage before their promises resolve. */
  flush: Graffiti["flush"] = async () => {};
  objectSize: Graffiti["objectSize"] = (...args) => this.graffitiLocalObjects.objectSize(...args);
  discover: Graffiti["discover"];
  continueDiscover: Graffiti["continueDiscover"];

  protected graffitiLocalMedia: GraffitiLocalMedia;
  postMedia: Graffiti["postMedia"];
  getMedia: Graffiti["getMedia"];
  deleteMedia: Graffiti["deleteMedia"];

  constructor(options?: GraffitiLocalOptions) {
    this.graffitiLocalObjects = new GraffitiLocalObjects(options);
    this.post = this.graffitiLocalObjects.post.bind(this.graffitiLocalObjects);
    this.preparePost = this.graffitiLocalObjects.preparePost.bind(
      this.graffitiLocalObjects,
    );
    this.postPrepared = this.graffitiLocalObjects.postPrepared.bind(
      this.graffitiLocalObjects,
    );
    this.get = this.graffitiLocalObjects.get.bind(this.graffitiLocalObjects);
    this.delete = this.graffitiLocalObjects.delete.bind(
      this.graffitiLocalObjects,
    );
    this.discover = this.graffitiLocalObjects.discover.bind(
      this.graffitiLocalObjects,
    );
    this.continueDiscover = this.graffitiLocalObjects.continueDiscover.bind(
      this.graffitiLocalObjects,
    );

    // Reuse the record store while keeping media out of the object API.
    this.graffitiLocalMedia = new GraffitiLocalMedia({
      post: <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.post<Schema>>) =>
        this.graffitiLocalObjects.postRecord<Schema>("media", ...args),
      get: <Schema extends JSONSchema>(...args: Parameters<typeof Graffiti.prototype.get<Schema>>) =>
        this.graffitiLocalObjects.getRecord<Schema>("media", ...args),
      delete: (...args) => this.graffitiLocalObjects.deleteRecord("media", ...args),
    });
    this.postMedia = this.graffitiLocalMedia.postMedia.bind(
      this.graffitiLocalMedia,
    );
    this.getMedia = this.graffitiLocalMedia.getMedia.bind(
      this.graffitiLocalMedia,
    );
    this.deleteMedia = this.graffitiLocalMedia.deleteMedia.bind(
      this.graffitiLocalMedia,
    );
  }
}
