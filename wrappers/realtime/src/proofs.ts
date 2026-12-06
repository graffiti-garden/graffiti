import type { Graffiti, GraffitiObjectBase, GraffitiSession } from "@graffiti-garden/api";

const prefix = "graffiti-realtime:proof:";

// Proofs have no channels. Remember just their URLs locally so a later page
// can remove abandoned ones without searching or retaining object history.
function storage() {
  try {
    if (typeof window !== "undefined" && navigator.locks) return window.localStorage;
  } catch { /* Storage may be unavailable in an embedded/private context. */ }
}

/** Hold a browser-managed lock while this proof is in use. Page exit frees it. */
export async function retainProof(object: GraffitiObjectBase, channel: string) {
  const saved = storage();
  if (!saved) return () => {};
  const held = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  void navigator.locks.request(prefix + object.url, async () => {
    held.resolve();
    await released.promise;
  }).catch(held.reject);
  await held.promise;
  try {
    saved.setItem(prefix + object.url, JSON.stringify({ actor: object.actor, channel }));
    return released.resolve;
  } catch (error) {
    released.resolve();
    throw error;
  }
}

export async function deleteProof(graffiti: Graffiti, url: string, session: GraffitiSession) {
  try {
    await graffiti.delete(url, session);
    await graffiti.flush(url, session);
  } catch (error) {
    // Another tab or a previous interrupted cleanup may already have deleted it.
    if (!(error instanceof Error) || error.name !== "GraffitiErrorNotFound") throw error;
  }
  storage()?.removeItem(prefix + url);
}

/** Best effort on joining: never wait for, or delete, another page's live proof. */
export async function deleteAbandonedProofs(graffiti: Graffiti, channel: string, session: GraffitiSession) {
  const saved = storage();
  if (!saved) return;
  for (const key of Object.keys(saved)) {
    if (!key.startsWith(prefix)) continue;
    const record = JSON.parse(saved.getItem(key) ?? "null");
    if (record?.actor !== session.actor || record.channel !== channel) continue;
    await navigator.locks.request(key, { ifAvailable: true }, async lock => {
      if (lock) await deleteProof(graffiti, key.slice(prefix.length), session);
    });
  }
}
