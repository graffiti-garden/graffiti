export interface ContentAddresses {
  /**
   * Derive a deterministic, collision-resistant address for
   * an input data blob.
   *
   * For a given method, all content addresses have the same byte length,
   * regardless of the size or contents of the input.
   *
   * @returns The content address for a data blob.
   * @throws If the content address method is unsupported.
   */
  register(
    /**
     * The [multihash method](https://multiformats.io/multihash/)
     * used to compute the content address, such as "sha2-256".
     * This method is embedded in the output content address.
     * The exposure of a method provides future-proofing: if a
     * content address implementation is used, its
     * output can be differentiated from existing content addresses.
     */
    method: string,
    /**
     * A data blob to derive a content address for. The same data blob
     * will always produce the same content address for a given method.
     */
    data: Uint8Array
  ): Promise<Uint8Array>;

  /**
   * Determine which method was used to compute a content address.
   *
   * @returns The [multihash method](https://multiformats.io/multihash/)
   * that was used to compute the content address, such as "sha2-256".
   * @throws If the content address format is unrecognized.
   */
  getMethod(
    /**
     * A content address that was produced by {@link register}.
     */
    address: Uint8Array
  ): Promise<string>;
}

export interface ChannelAttestations {
  /**
   * Attest knowledge of a set of channels, without revealing the channels.
   *
   * Attestations are bound to a particular actor. This prevents an actor
   * from re-using an attestation made by and bound to another actor.
   *
   * Attestations are also not idempotent: each call to `attest` produces
   * a new attestation, even for the same actor and channel set. This
   * prevents the leakage of usage patterns for channels that someone does
   * not already know.
   *
   * @returns Return an opaque attestation that can be passed to {@link match}
   * to determine which channels are known to the actor.
   * @throws If the attestation method is unsupported.
   */
  attest(
    /**
     * The method used to attest a set of channels. This method is embedded
     * in the output attestation so that callers of {@link match} know
     * which attestation method to use. The exposure of a method provides
     * future-proofing: if a new attestation implementation is used, its
     * output can be differentiated from existing attestations.
     */
    method: string,
    /**
     * The actor to bind the attestation to.
     */
    actor: string,
    /**
     * The channels to attest knowledge of. Repeated names count once.
     * The empty set also gets a fresh attestation on each call.
     */
    channels: string[]
  ): Promise<Uint8Array>;

  /**
   * Match a set of candidate channels against an attestation.
   * Order and duplicates have no significance. Extra candidates do not
   * affect completeness. An empty attested set is always complete.
   *
   * @returns The matching channels and whether they cover every attested channel.
   * @throws If the attestation format is unrecognized.
   */
  match(
    /**
     * An attestation produced by {@link attest}. It identifies the method to use.
     */
    attestation: Uint8Array,
    /**
     * The actor to check against the attestation. A different actor yields no matches.
     */
    actor: string,
    /**
     * Channel names to check. They need not include every attested channel.
     */
    candidateChannels: string[]
  ): Promise<{ channels: string[]; complete: boolean }>;
}

export interface AllowedAttestations {
  /**
   * Attest the presence of an actor on an allowed list,
   * without revealing the actor.
   *
   * Each call to `attest` produces a fresh attestation and ticket, even
   * for the same actor. Comparing attestations alone does not reveal
   * whether two allowed lists include the same actor.
   *
   * @returns The attestation to include in the allowed list and a ticket
   * to give to the recipient. Anyone with both can use {@link validate}
   * to check a candidate actor against this attestation.
   * @throws If the attestation method is unsupported.
   */
  attest(
    /**
     * The method used to attest the actor's inclusion, such as `hmac:sha2-256`.
     * The attestation identifies the method so {@link validate} can check
     * attestations made with different methods without a separate method argument.
     */
    method: string,
    /**
     * The actor on the allowed list.
     */
    actor: string
  ): Promise<{ attestation: Uint8Array; ticket: Uint8Array }>;

  /**
   * Check an actor's inclusion in an allowed list using the ticket
   * and the corresponding attestation from the list.
   *
   * @returns `true` if the attestation matches the actor and ticket.
   * A different actor or a different ticket yields `false`.
   * @throws If the attestation format is unrecognized.
   */
  validate(
    /**
     * The attestation from the allowed list. It identifies the method to use.
     */
    attestation: Uint8Array,
    /**
     * The actor to check for inclusion.
     */
    actor: string,
    /**
     * The ticket returned by {@link attest}.
     */
    ticket: Uint8Array
  ): Promise<boolean>;
}

export interface PersonalChannelMasks {
  /**
   * Derive a stable lookup identifier for a channel in one actor's personal inbox.
   * A sender and reader who know the channel can compute the same identifier
   * across devices and inbox providers. Repeated channels are linkable for
   * that actor, and anyone who knows the actor can test channel guesses.
   *
   * @returns The masked channel bytes, including the method identifier,
   * to encode for sending and querying.
   * @throws If the masking method is unsupported.
   */
  mask(
    /**
     * The masking method to use. The sender and reader must use the same
     * method to derive the same lookup identifier.
     */
    method: string,
    /**
     * The recipient's actor ID, including for the author's own copy.
     */
    recipient: string,
    /**
     * The original channel name.
     */
    channel: string
  ): Promise<Uint8Array>;

  /**
   * Determine which method was used to mask a personal inbox channel.
   *
   * @returns The method to pass to {@link mask} to reproduce the identifier
   * for the same recipient and channel.
   * @throws If the mask format is unrecognized.
   */
  getMethod(
    /**
     * A personal channel mask produced by {@link mask}.
     */
    mask: Uint8Array
  ): Promise<string>;
}
