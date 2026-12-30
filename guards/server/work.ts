import childProcess from "node:child_process";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import zlib from "node:zlib";

/**
 * Counts what costs a server time, so that no guard has to look at a clock. It
 * also makes password hashes cheap: guards sign in thousands of times.
 */
export const work = {
  passwordHashes: 0,
  /** Functions of Node that make every other request wait. */
  blocking: [] as string[],
  /** Characters that JSON.parse read and JSON.stringify wrote. */
  json: 0,
  /** The sizes that each comparison in constant time looked at. */
  comparisons: [] as string[],
};

export function resetWork(): void {
  Object.assign(work, { passwordHashes: 0, blocking: [], json: 0, comparisons: [] });
}

type Functions = Record<string, (...args: never[]) => unknown>;
const replace = (owner: object, name: string, make: (original: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown) => {
  const functions = owner as Functions;
  functions[name] = make((functions[name] as (...args: unknown[]) => unknown).bind(owner)) as Functions[string];
};

const { createHash } = crypto;
const cheapHash = (password: unknown, salt: unknown, length: number) =>
  Buffer.alloc(length, createHash("sha256").update(password as Buffer).update("\0").update(salt as Buffer).digest());

for (const [name, lengthAt] of [["scrypt", 2], ["pbkdf2", 3]] as const) {
  replace(crypto, `${name}Sync`, () => (...args) => {
    work.passwordHashes++;
    return cheapHash(args[0], args[1], args[lengthAt] as number);
  });
  replace(crypto, name, () => (...args) => {
    work.passwordHashes++;
    const key = cheapHash(args[0], args[1], args[lengthAt] as number);
    setImmediate(() => (args.at(-1) as (error: null, key: Buffer) => void)(null, key));
  });
}
for (const owner of [crypto, zlib, childProcess] as object[]) {
  for (const name of Object.keys(owner).filter((name) => name.endsWith("Sync"))) {
    replace(owner, name, (original) => (...args) => {
      work.blocking.push(name);
      return original(...args);
    });
  }
}
replace(crypto, "timingSafeEqual", (original) => (...args) => {
  work.comparisons.push(args.map((arg) => (arg as Buffer).byteLength).join(":"));
  return original(...args);
});
syncBuiltinESMExports();

replace(JSON, "parse", (original) => (...args) => {
  work.json += String(args[0]).length;
  return original(...args);
});
replace(JSON, "stringify", (original) => (...args) => {
  const text = original(...args) as string | undefined;
  work.json += text?.length ?? 0;
  return text;
});
