import { expect, it } from "vitest";
import { createEntity } from "../factory";
import { createTableNaming } from "../tableNaming";

const tables = (...names: string[]) => names.map((name) => createEntity({ name }));

it("moves only occupied numbers and keeps every name usable", () => {
  const entities = tables("a", "a", "a", "a~2", "a~4", "a~2", "a~2~2");
  const naming = createTableNaming(entities);
  const names = entities.map(({ id }) => naming.nameOf(id));
  expect(names).toEqual(["a", "a~5", "a~3", "a~2", "a~4", "a~2~3", "a~2~2"]);
  names.forEach((name, i) => expect(naming.find(name!)).toBe(entities[i]));
});

it("does not scan the tables again for a name", () => {
  const entities = tables("a", "a");
  const naming = createTableNaming(entities);
  const second = entities.pop()!;
  expect(naming.nameOf(second.id)).toBe("a~2");
});

it("tries numbered names, displayed names and case in order", () => {
  const entities = tables("a\nb", "a\nb", " É ", "é", " x", "x ", "X", " y", "Y ", "\u200b");
  const { find } = createTableNaming(entities);
  expect(find("a\nb~01")).toBe(entities[0]);
  expect(find("a b~2")).toBe(entities[1]);
  expect(find("E\u0301")).toBe(entities[2]);
  expect(find("x")).toBeUndefined();
  expect(find("X")).toBe(entities[6]);
  expect(find("y\u200b ")).toBe(entities[7]);
  expect(find("y")).toBe(entities[7]);
  expect(find("A B~2")).toBe(entities[1]);
  expect(find(" ")).toBeUndefined();
  expect(createTableNaming(tables(" abc", "ABC ")).find("Abc")).toBeUndefined();
  expect(createTableNaming(tables("abc", "ABC")).find("Abc")?.name).toBe("abc");
});
