import { hexToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vitest";
import { contentAddressesTests } from "../../../../tests/index.js";
import { ContentAddresses } from "../index.js";

const method = "sha2-256";
contentAddressesTests(() => new ContentAddresses(), method);

const addresses = new ContentAddresses();
const abc = hexToBytes(
  "1220ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
);

test("uses the SHA2-256 multihash of abc", async () => {
  expect(await addresses.register(method, new TextEncoder().encode("abc"))).toEqual(
    abc,
  );
  expect(await addresses.getMethod(abc)).toBe(method);
});

test("rejects an unknown hash code or an address with a missing digest byte", async () => {
  const unknown = abc.slice();
  unknown[0] = 0xff;
  await expect(addresses.getMethod(unknown)).rejects.toThrow();
  await expect(addresses.getMethod(abc.subarray(0, -1))).rejects.toThrow();
});
