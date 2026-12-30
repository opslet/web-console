// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ZhangTianJie <ztj1993@gmail.com>

// Minimal Node.js ambient declarations for typechecking tests/*.ts without @types/node.

declare module "node:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
}

declare module "node:assert/strict" {
  interface AssertStrict {
    equal<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    deepEqual<T>(actual: unknown, expected: T, message?: string | Error): asserts actual is T;
    ok(value: unknown, message?: string | Error): asserts value;
    throws(
      fn: () => unknown,
      error?: RegExp | (new (...args: never[]) => unknown) | ((err: unknown) => boolean) | string,
      message?: string | Error,
    ): void;
    rejects(
      asyncFn: (() => Promise<unknown>) | Promise<unknown>,
      error?: RegExp | (new (...args: never[]) => unknown) | ((err: unknown) => boolean) | string,
      message?: string | Error,
    ): Promise<void>;
  }
  const assert: AssertStrict;
  export default assert;
}

declare module "node:crypto" {
  interface HashLike {
    update(data: string | Uint8Array): this;
    digest(encoding: "hex"): string;
    digest(): Uint8Array;
  }
  interface CipherAeadLike {
    setAAD(aad: Uint8Array): this;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
    getAuthTag(): NodeBuffer;
  }
  const crypto: {
    randomBytes(size: number): Uint8Array<ArrayBuffer>;
    createHash(algorithm: string): HashLike;
    createHmac(algorithm: string, key: string | Uint8Array): HashLike;
    createCipheriv(
      algorithm: string,
      key: Uint8Array,
      iv: Uint8Array,
      options?: { authTagLength?: number },
    ): CipherAeadLike;
    hkdfSync(
      digest: string,
      ikm: string | Uint8Array,
      salt: string | Uint8Array,
      info: string | Uint8Array,
      keylen: number,
    ): ArrayBuffer;
  };
  export default crypto;
}

interface NodeBuffer extends Uint8Array<ArrayBuffer> {
  toString(encoding?: string): string;
  readBigUInt64BE(offset?: number): bigint;
  subarray(start?: number, end?: number): NodeBuffer;
}

interface NodeBufferConstructor {
  from(data: string | ArrayBufferLike | ArrayLike<number> | Uint8Array, encoding?: string): NodeBuffer;
  concat(list: readonly Uint8Array[]): NodeBuffer;
  byteLength(str: string | Uint8Array, encoding?: string): number;
}

declare const Buffer: NodeBufferConstructor;
