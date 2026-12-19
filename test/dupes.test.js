import { test } from "node:test";
import assert from "node:assert/strict";
import * as d from "../lastfm-editor/lib/dupes.js";

test("keys", () => {
  assert.equal(d.basicKey("1.5кг Отличного Пюре"), d.basicKey("1,5 кг отличного пюре"));
  assert.equal(d.basicKey("Björk"), "bjork");
  assert.equal(d.basicKey("Ёлка"), d.basicKey("Елка"));
  assert.equal(d.basicKey("The Beatles"), "beatles");
  assert.equal(d.translitKey("Мумий Тролль"), d.translitKey("Mumiy Troll"));
  assert.equal(d.translitKey("Земфира"), d.translitKey("Zemfira"));
  assert.equal(d.translitKey("Ленинград"), d.translitKey("Leningrad"));
});

test("distance", () => {
  assert.equal(d.distance("splin", "splean", 2), 2);
  assert.equal(d.distance("abc", "abcdef", 1), 2);
});

test("splitCollab", () => {
  assert.deepEqual(d.splitCollab("Noize MC feat. Монеточка"), ["Noize MC", "Монеточка"]);
  assert.deepEqual(d.splitCollab("A & B, C"), ["A", "B", "C"]);
  assert.deepEqual(d.splitCollab("Баста и Скриптонит"), ["Баста", "Скриптонит"]);
  assert.equal(d.splitCollab("Radiohead"), null);
});

test("findDuplicates groups and collabs", () => {
  const { groups, collabs } = d.findDuplicates([
    { name: "1,5 кг отличного пюре", count: 600 },
    { name: "1.5кг Отличного Пюре", count: 40 },
    { name: "1.5 кг отличного пюре", count: 80 },
    { name: "Мумий Тролль", count: 300 },
    { name: "Mumiy Troll", count: 20 },
    { name: "Сплин", count: 500 },
    { name: "Splean", count: 10 },
    { name: "Noize MC", count: 200 },
    { name: "Noize MC feat. Монеточка", count: 5 },
    { name: "Монеточка", count: 50 },
    { name: "Earth, Wind & Fire", count: 9 },
    { name: "Kino", count: 100 },
    { name: "Kiss", count: 3 },
    { name: "Muse", count: 30 },
    { name: "Mute", count: 3 },
  ]);
  const find = (n) => groups.find((g) => g.names.some((x) => x.name === n));
  const puree = find("1,5 кг отличного пюре");
  assert.equal(puree.kind, "same");
  assert.equal(puree.names.length, 3);
  assert.equal(puree.target, "1,5 кг отличного пюре");
  assert.equal(find("Mumiy Troll").kind, "translit");
  assert.equal(find("Splean").kind, "similar");
  assert.equal(find("Kino"), undefined); // short names need an exact match
  assert.equal(find("Muse"), undefined);
  assert.equal(collabs.length, 1);
  assert.equal(collabs[0].name, "Noize MC feat. Монеточка");
  assert.deepEqual(collabs[0].parts.map((p) => p.artist?.name), ["Noize MC", "Монеточка"]);
});

test("3000 artists run quickly", () => {
  const words = ["red", "blue", "moon", "star", "dark", "light", "river", "stone", "night", "fire", "ice", "wolf"];
  const artists = Array.from({ length: 3000 }, (_, i) =>
    ({ name: `${words[i % 12]} ${words[(i * 7) % 12]} ${i}`, count: i }));
  const t = Date.now();
  d.findDuplicates(artists);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
