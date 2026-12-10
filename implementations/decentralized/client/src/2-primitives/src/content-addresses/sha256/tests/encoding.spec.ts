import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { ContentAddresses, CONTENT_ADDRESS_METHOD_SHA256 } from "../index.js";

const addresses = new ContentAddresses();
const abc = hexToBytes("1220ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");

test("uses the SHA2-256 multihash of abc", async () => {
  expect(await addresses.register(CONTENT_ADDRESS_METHOD_SHA256, new TextEncoder().encode("abc"))).toEqual(abc);
  expect(await addresses.getMethod(abc)).toBe(CONTENT_ADDRESS_METHOD_SHA256);
});

test("rejects an unknown hash code or an address with a missing digest byte", async () => {
  const unknown = abc.slice();
  unknown[0] = 0xff;
  await expect(addresses.getMethod(unknown)).rejects.toThrow();
  await expect(addresses.getMethod(abc.subarray(0, -1))).rejects.toThrow();
});
