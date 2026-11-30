import { Binary, MongoServerError } from "mongodb";
import { InboxError, keyId, readRequest } from "./protocol.mjs";
import { live, queryPage } from "./query.mjs";

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function scopeSchema(db, scope) {
  const name = "f_" + scope._id;
  const [termKey, numberKey] = scope.keys.map((key) => keyId(key.value()));
  const encryptedFields = {
    escCollection: "enxcol_." + name + ".esc",
    ecocCollection: "enxcol_." + name + ".ecoc",
    fields: [
      { path: "term", bsonType: "string", keyId: termKey, queries: { queryType: "equality", contention: 0 } },
      { path: "n", bsonType: "double", keyId: numberKey, queries: { queryType: "range", contention: 0, sparsity: 2 } },
    ],
  };
  return {
    name, encryptedFields,
    // Ordinary drivers do not attach this wire metadata for already-encrypted
    // commands. MongoDB uses it to process the browser's subtype 6 payloads.
    encryptionInformation: { type: 1, schema: { [db.databaseName + "." + name]: encryptedFields } },
  };
}

async function createIfMissing(db, command) {
  try {
    await db.command(command);
  } catch (error) {
    if (error.code !== 48) throw error; // NamespaceExists
  }
}

async function encryptedWrite(db, command, session) {
  const result = await db.command(command, { session });
  if (result.writeErrors?.length) throw new MongoServerError(result.writeErrors[0]);
  if (result.writeConcernError) throw new MongoServerError(result.writeConcernError);
}

export class SharedInboxStore {
  constructor(db) {
    this.db = db;
    this.scopes = db.collection("scopes");
    this.messages = db.collection("messages");
    this.pins = db.collection("pins");
  }

  async initialize() {
    const hello = await this.db.admin().command({ hello: 1 });
    if (hello.maxWireVersion < 25 || !(hello.setName || hello.msg === "isdbgrid")) {
      throw new Error("Encrypted shared inbox requires a MongoDB 8.0+ replica set or sharded cluster");
    }
    await createIfMissing(this.db, { create: "scopes" });
    await createIfMissing(this.db, { create: "pins" });
    await this.messages.createIndex({ scope: 1, seq: 1 }, { unique: true });
    await this.messages.createIndex({ pinCount: 1, expires: 1 });
  }

  async transaction(fn) {
    return this.db.client.withSession((session) => session.withTransaction(() => fn(session), {
      readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary",
    }));
  }

  async handle(operation, input, account) {
    const request = readRequest(operation, input);
    switch (operation) {
      case "keys": return { status: 200, body: await this.keys(request) };
      case "send": {
        const created = await this.send(request);
        return { status: created ? 201 : 200, body: { id: request.id } };
      }
      case "query": {
        const scope = await this.scopes.findOne({ _id: request.scope });
        const body = scope
          ? await queryPage(this.db, scope.ready ? scopeSchema(this.db, scope) : undefined, request, scope.seq)
          : { results: [], after: request.after, hasMore: false };
        return { status: 200, body };
      }
      case "pin":
      case "unpin":
        if (!Number.isSafeInteger(account) || account <= 0) throw new InboxError(401, "Account required");
        await this.setPins(request.ids, account, operation === "pin");
        return { status: 204 };
      default:
        throw new InboxError(404, "Unknown encrypted inbox operation");
    }
  }

  async keys({ scope, keys }) {
    let current;
    if (keys) {
      // A duplicate on concurrent initial upserts means the other pair won.
      // Read from the primary so both writers always encrypt with that pair.
      try {
        current = await this.scopes.findOneAndUpdate({ _id: scope, keys: { $exists: false } }, {
          $set: { keys: keys.map((key) => new Binary(key)) },
          $setOnInsert: { seq: 0, ready: false },
        }, { upsert: true, returnDocument: "after", writeConcern: { w: "majority" } });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    current ??= await this.scopes.findOne({ _id: scope });
    return { keys: current?.keys?.map((key) => key.value()) ?? null };
  }

  async prepare(scopeId) {
    const scope = await this.scopes.findOne({ _id: scopeId });
    if (!scope?.keys) throw new InboxError(404, "Unknown searchable inbox");
    const schema = scopeSchema(this.db, scope);
    if (scope.ready) return schema;

    // Create the same clustered metadata collections and index as
    // MongoClient.createEncryptedCollection, retrying each DDL step independently.
    const { name, encryptedFields } = schema;
    for (const metadata of [encryptedFields.escCollection, encryptedFields.ecocCollection]) {
      await createIfMissing(this.db, { create: metadata, clusteredIndex: { key: { _id: 1 }, unique: true } });
    }
    await createIfMissing(this.db, { create: name, encryptedFields });
    await this.db.collection(name).createIndex({ __safeContent__: 1 });
    await this.db.collection(name).createIndex({ seq: 1 });
    await this.scopes.updateOne({ _id: scopeId }, { $set: { ready: true } }, { writeConcern: { w: "majority" } });
    return schema;
  }

  async send({ scope, id, envelope, rows }) {
    let schema;
    if (rows.length) {
      schema = await this.prepare(scope);
    } else {
      // URL-only announcements need sequence numbers but no search keys,
      // encrypted fields or per-URL MongoDB collections.
      try {
        await this.scopes.updateOne({ _id: scope }, { $setOnInsert: { seq: 0, ready: false } },
          { upsert: true, writeConcern: { w: "majority" } });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    return this.transaction(async (session) => {
      const now = new Date();
      const existing = await this.messages.findOne({ _id: id }, { session });
      if (existing) {
        if (existing.scope !== scope) throw new InboxError(409, "Message ID belongs to another scope");
        if (existing.pinCount || existing.expires > now) return false;
        await this.remove(existing, session, schema);
      }
      // Incrementing this counter in the same transaction serializes commits.
      // A cursor cannot skip a slow sender with an earlier reserved sequence.
      const { seq } = await this.scopes.findOneAndUpdate({ _id: scope },
        { $inc: { seq: 1 } }, { session, returnDocument: "after", projection: { seq: 1 } });
      await this.messages.insertOne({
        _id: id, scope, seq, envelope, rowCount: rows.length,
        pinCount: 0, expires: new Date(+now + RETENTION_MS),
      }, { session });
      if (rows.length) {
        await encryptedWrite(this.db, {
          insert: schema.name,
          documents: rows.map((row, i) => ({ _id: { seq, i }, seq, ...row })),
          encryptionInformation: schema.encryptionInformation,
        }, session);
      }
      return true;
    });
  }

  async remove(message, session, schema) {
    // Queryable Encryption permits single-document deletes. The row IDs are
    // deterministic so collection never has to fetch or decrypt the facts.
    if (message.rowCount && !schema) {
      const scope = await this.scopes.findOne({ _id: message.scope }, { session });
      schema = scopeSchema(this.db, scope);
    }
    for (let i = 0; i < message.rowCount; i++) {
      await encryptedWrite(this.db, {
        delete: schema.name, deletes: [{ q: { _id: { seq: message.seq, i } }, limit: 1 }],
        encryptionInformation: schema.encryptionInformation,
      }, session);
    }
    await this.messages.deleteOne({ _id: message._id }, { session });
  }

  async setPins(ids, account, add) {
    await this.transaction(async (session) => {
      if (add) {
        const count = await this.messages.countDocuments({ _id: { $in: ids }, ...live(new Date()) }, { session });
        if (count !== ids.length) throw new InboxError(404, "Message to pin is missing or expired");
      }
      for (const id of ids) {
        const pin = { _id: { id, account } };
        const changed = add
          ? (await this.pins.updateOne(pin, { $setOnInsert: { created: new Date() } }, { upsert: true, session })).upsertedCount
          : (await this.pins.deleteOne(pin, { session })).deletedCount;
        if (changed) await this.messages.updateOne({ _id: id }, { $inc: { pinCount: add ? 1 : -1 } }, { session });
      }
    });
  }

  async collectExpired() {
    const expired = { pinCount: 0, expires: { $lte: new Date() } };
    for await (const entry of this.messages.find(expired, { projection: { _id: 1 } })) {
      await this.transaction(async (session) => {
        const message = await this.messages.findOne({ _id: entry._id, ...expired }, { session });
        if (!message) return;
        await this.remove(message, session);
      });
    }
  }
}
