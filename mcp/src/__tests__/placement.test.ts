import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEntity } from "../../../client/src/core/model/factory";
import type { Entity } from "../../../client/src/core/model/types";
import { placeNewTables } from "../placement";

const make = (name: string, domain: string, x = 0, y = 0): Entity =>
  ({ ...createEntity({ name, domain }), id: name, width: 200, height: 100, position: { x, y } });
const place = (old: Entity[], ...added: Entity[]) =>
  placeNewTables([...old, ...added], new Set(added.map(({ id }) => id))).slice(old.length).map(({ position }) => position);
const doOverlap = (a: Entity, b: Entity) =>
  a.position.x < b.position.x + b.width && b.position.x < a.position.x + a.width &&
  a.position.y < b.position.y + b.height && b.position.y < a.position.y + a.height;

describe("placeNewTables", () => {
  it("puts a table beside the tables of its domain", () => {
    const old = [make("books", "book", 1_000, 1_000), make("members", "member", 1_000, 2_000)];
    assert.deepEqual(place(old, make("copies", "book")), [{ x: 1_000, y: 1_172 }]);
    assert.deepEqual(place(old, make("copies", "book"), make("authors", "book")), [{ x: 1_000, y: 1_172 }, { x: 1_280, y: 1_000 }]);
  });

  it("does not let the box of a domain reach a table of another one", () => {
    const below = make("members", "member", 1_000, 1_250);
    assert.deepEqual(place([make("books", "book", 1_000, 1_000), below], make("copies", "book")), [{ x: 1_280, y: 1_000 }]);
  });

  it("still stays close where the domains are mixed already", () => {
    const mixed = [make("a", "book", 0, 0), make("b", "member", 300, 0), make("c", "book", 600, 0)];
    assert.deepEqual(place(mixed, make("d", "book")), [{ x: 0, y: 172 }]);
    assert.deepEqual(place(mixed, ...["d", "e", "f"].map((name) => make(name, "book"))), [{ x: 0, y: 172 }, { x: 600, y: 172 }, { x: 280, y: 172 }]);
  });

  it("never moves an old table and never covers one", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % limit;
    };
    for (let round = 0; round < 200; round += 1) {
      const old: Entity[] = [];
      for (let index = 0; index < 12; index += 1) {
        const next = make(`old${index}`, `d${random(4)}`, random(2_500), random(1_500));
        if (!old.some((other) => doOverlap(other, next))) old.push(next);
      }
      const added = Array.from({ length: 6 }, (_, index) => make(`new${index}`, `d${random(5)}`));
      const result = placeNewTables([...old, ...added], new Set(added.map(({ id }) => id)));
      assert.deepEqual(result.slice(0, old.length), old);
      result.forEach((entity, index) => {
        const other = result.slice(0, index).find((candidate) => doOverlap(candidate, entity));
        assert.equal(other, undefined, `round ${round}: ${entity.name} lies on ${other?.name}`);
      });
    }
  });
});
