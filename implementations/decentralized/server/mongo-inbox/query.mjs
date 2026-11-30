export function live(now) {
  return { $or: [{ pinCount: { $gt: 0 } }, { expires: { $gt: now } }] };
}

// A candidate must match at least one of these positive facts. An empty list
// is impossible; null means the expression can also match a message with no facts.
function anchors(filter, sizes, alternatives) {
  if (filter === true || filter.not !== undefined) return null;
  if (filter === false) return [];
  if (filter.row) return [filter];
  if (filter.and) {
    const usable = filter.and.map((child) => anchors(child, sizes, alternatives)).filter((a) => a !== null);
    if (alternatives && usable.length > 1) for (const leaf of usable.flat()) alternatives.add(leaf);
    const size = (group) => group.reduce((sum, leaf) => sum + (sizes.get(leaf) ?? 32), 0);
    usable.sort((a, b) => size(a) - size(b) || a.length - b.length || Number(!!b[0]?.row.n) - Number(!!a[0]?.row.n));
    return usable[0] ?? null;
  }
  const choices = filter.or.map((child) => anchors(child, sizes, alternatives));
  return choices.includes(null) ? null : choices.flat();
}

function leaves(filter, output) {
  if (typeof filter === "boolean") return;
  if (filter.row) output.push(filter);
  else if (filter.not !== undefined) leaves(filter.not, output);
  else for (const child of filter.and ?? filter.or) leaves(child, output);
}

function matches(filter, has) {
  if (typeof filter === "boolean") return filter;
  if (filter.row) return has(filter);
  if (filter.not !== undefined) return !matches(filter.not, has);
  if (filter.and) return filter.and.every((child) => matches(child, has));
  return filter.or.some((child) => matches(child, has));
}

function factCursor(db, schema, leaf, seq, ordered, sample = 0) {
  return db.runCursorCommand({
    find: schema.name, filter: { ...leaf.row, seq },
    projection: { seq: 1, _id: 0 }, batchSize: sample || 100,
    ...(ordered || sample ? { hint: { __safeContent__: 1 } } : {}),
    ...(ordered ? { sort: { seq: 1 } } : {}),
    ...(sample ? { limit: sample } : {}),
    encryptionInformation: schema.encryptionInformation,
  });
}

async function chooseAnchors(db, schema, filter, seq) {
  const sizes = new Map();
  const alternatives = new Set();
  const initial = anchors(filter, sizes, alternatives);
  if (!initial?.length || alternatives.size < 2 || seq.$lte - seq.$gt <= 128) return initial;
  // Path/type tests and an exact value look identical to this service. Sample
  // at most 32 indexed hits per alternative to avoid anchoring a large profile
  // query on a property that every message has. These probes need no sort.
  await Promise.all([...alternatives].slice(0, 8).map(async (leaf) => {
    sizes.set(leaf, (await factCursor(db, schema, leaf, seq, false, 32).toArray()).length);
  }));
  return anchors(filter, sizes);
}

async function* candidateSequences(db, schema, scope, seq, now, positive) {
  if (positive === null) {
    const cursor = db.collection("messages").find({ scope, seq, ...live(now) }, { projection: { seq: 1 } }).sort({ seq: 1 });
    for await (const message of cursor) yield { seq: message.seq, facts: [] };
    return;
  }
  // Each cursor uses Mongo's encrypted index. Merge them by message sequence
  // so OR over different rows paginates without duplicate or skipped messages.
  const cursors = positive.map((leaf) => factCursor(db, schema, leaf, seq, true));
  try {
    const current = await Promise.all(cursors.map((cursor) => cursor.next()));
    for (;;) {
      const next = Math.min(...current.map((row) => row?.seq ?? Infinity));
      if (next === Infinity) return;
      yield { seq: next, facts: positive.filter((_, i) => current[i]?.seq === next) };
      for (let i = 0; i < current.length; i++) {
        while (current[i]?.seq === next) current[i] = await cursors[i].next();
      }
    }
  } finally {
    await Promise.all(cursors.map((cursor) => cursor.close()));
  }
}

export async function queryPage(db, schema, { scope, after, filter, limit }, high) {
  const end = { after: Math.max(high, after), hasMore: false };
  if (!schema) filter = matches(filter, () => false);
  if (after >= high || filter === false) return { results: [], ...end };
  const now = new Date();
  const seq = { $gt: after, $lte: high };
  if (filter === true) {
    const docs = await db.collection("messages").find({ scope, seq, ...live(now) },
      { projection: { envelope: 1, seq: 1 } }).sort({ seq: 1 }).limit(limit + 1).toArray();
    const results = docs.slice(0, limit).map((m) => ({ id: m._id, seq: m.seq, envelope: m.envelope.value() }));
    return docs.length > limit ? { results, after: results.at(-1).seq, hasMore: true } : { results, ...end };
  }
  let positive = await chooseAnchors(db, schema, filter, seq);
  if (positive?.length === 0) return { results: [], ...end };
  // Bound the number of simultaneously open cursors for very wide ORs.
  if (positive && positive.length > 16) positive = null;
  const tests = [];
  leaves(filter, tests);
  const results = [];
  const group = [];
  const known = new Map((positive ?? []).map((leaf) => [leaf, new Set()]));

  async function collect() {
    const hits = new Map(known);
    for (const leaf of tests) {
      if (!known.has(leaf)) {
        const seen = new Set();
        for await (const row of factCursor(db, schema, leaf, { $in: group }, false)) seen.add(row.seq);
        hits.set(leaf, seen);
      }
    }
    // Evaluate boolean logic on message IDs. Different facts in an AND may
    // live on different rows; a NOT must include messages missing the field.
    const matched = group.filter((seq) => matches(filter, (leaf) => hits.get(leaf).has(seq)));
    for (const proven of known.values()) proven.clear();
    group.length = 0;
    if (!matched.length) return false;
    const documents = db.collection("messages").find(
      { scope, seq: { $in: matched }, ...live(now) },
      { projection: { envelope: 1, seq: 1 } },
    ).sort({ seq: 1 });
    for await (const message of documents) {
      if (results.length === limit) return true;
      results.push({ id: message._id, envelope: message.envelope.value(), seq: message.seq });
    }
    return false;
  }

  for await (const candidate of candidateSequences(db, schema, scope, seq, now, positive)) {
    group.push(candidate.seq);
    for (const leaf of candidate.facts) known.get(leaf).add(candidate.seq);
    if (group.length === limit + 1 && await collect()) {
      return { results, after: results.at(-1).seq, hasMore: true };
    }
  }
  if (group.length && await collect()) return { results, after: results.at(-1).seq, hasMore: true };
  return { results, ...end };
}
