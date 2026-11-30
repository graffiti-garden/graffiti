export type Primitive = (op: number, key: Uint8Array, iv: Uint8Array, input: Uint8Array, output: Uint8Array<ArrayBuffer>) => number;
export interface MongoCryptModule {
  HEAPU8: Uint8Array<ArrayBuffer>;
  _malloc(length: number): number;
  _free(ptr: number): void;
  UTF8ToString(ptr: number): string;
  _qe_open(wrappingKey: number): number;
  _qe_close(client: number): void;
  _qe_error(): number;
  _qe_create_key(client: number): number;
  _qe_transform(client: number, mode: number, uuid: number, key: number, keyLength: number,
    input: number, inputLength: number, options: number, optionsLength: number): number;
}
export default function load(options: { primitive: Primitive }): Promise<MongoCryptModule>;
