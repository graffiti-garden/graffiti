# Inbox roadmap

The recovery/cache refactors, authenticated pins, publication rollback, `p` hints,
and personal auto-pinning are merged. #133 also removed client label writes.
The public Graffiti API stays unchanged.

Review the small steps first:

| PR | Change | Code dependency |
| --- | --- | --- |
| [#134](https://github.com/graffiti-garden/graffiti/pull/134) | Remove legacy inbox APIs, label fields/table, and unused cache methods | Main |
| [#135](https://github.com/graffiti-garden/graffiti/pull/135) | Isolate missing entries in automatic pin batches | Main; independent |
| [#137](https://github.com/graffiti-garden/graffiti/pull/137) | Verify deletion hints against retained originals; retry failed checks | #134 |
| [#138](https://github.com/graffiti-garden/graffiti/pull/138) | Unpin verified deleted entries; remove announcement-ID bookkeeping | #137 |
| [#136](https://github.com/graffiti-garden/graffiti/pull/136) | Shared-entry retention, safe cursor deadlines, bounded collection | #134; independent of #137/#138 |
| [#139](https://github.com/graffiti-garden/graffiti/pull/139) | Read-only legacy audit and reviewable pin SQL | #137; running it also requires #136's migration |

Each PR describes its review order and validation. These replace the combined
#106 and stale #107/#108 drafts. Retarget descendants to main as their bases merge;
do not merge them into temporary parent branches.

## Deployment order

1. Deploy the updated client before the label-free server. The new client accepts
   old and new envelopes. Deploy that server, then apply migration 0010.
2. Deploy the hint-reading client (#137) before clients publish new hints (#138).
3. Deploy the client cleanup before enabling retention. Apply migration 0011
   before deploying the retention worker. Personal expiry stays disabled; legacy
   rows without arrival timestamps remain exempt.
4. Run the audit after those migrations. Review its report and SQL separately;
   applying the generated plan is an operator action, not part of the audit.

The inbox service owns HTTP/decoding; inbox history owns pagination/throttling;
the message store owns immutable cached bodies. Graffiti owns verification,
sponsorship policy, and retries. No verification moves into the inbox service.

[Replay cache before network finishes, retaining errors](./cache-first-reads.md)
remains a separate proposal, not an implemented part of this roadmap.
