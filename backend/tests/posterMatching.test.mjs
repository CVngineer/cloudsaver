import assert from "node:assert/strict";
import test from "node:test";
import { normalizePosterQuery as normalize, selectPosterUrl as select } from "../src/utils/posterMatching.ts";

for (const title of [
  "无耻之徒(美版)第六季", "【美剧】无耻之徒.1-10季",
  "无耻之徒 S01-S11（合集）1080P 中字字幕 31.37GB",
  "无耻之徒(美版) 第十一季", "无耻之徒 全十一",
  "无耻之徒 第五季（2008） - 📦 【无耻之徒1-11季】",
  "【夸克网盘】无耻之徒 S01E01 WEB-DL AAC 5.1",
]) test(`normalizes release name: ${title}`, () => assert.equal(normalize(title)?.title, "无耻之徒"));

test("preserves numeric and numeric-leading work titles", () => {
  for (const title of ["1984", "2001: A Space Odyssey", "2001太空漫游", "1917", "1899"]) {
    assert.equal(normalize(title)?.title, title);
    assert.equal(normalize(title)?.year, undefined);
  }
});
test("extracts release year and season metadata independently", () => {
  assert.equal(normalize("星际穿越.2014.1080p")?.year, "2014");
  assert.equal(normalize("星际穿越.2014.1080p")?.title, "星际穿越");
  assert.equal(normalize("无耻之徒 第六季 (2016)")?.hasSeason, true);
  assert.equal(normalize("无耻之徒 第六季 (2016)")?.year, "2016");
});
test("retains meaningful title words and strips edge drive labels", () => {
  assert.equal(normalize("【夸克】阿里巴巴与四十大盗【1080P】")?.title, "阿里巴巴与四十大盗");
  assert.equal(normalize("Spider-Man 2 1080P")?.title, "Spider-Man 2");
});
const tv = (extra = {}) => ({ media_type: "tv", name: "无耻之徒（美版）", original_name: "Shameless", poster_path: "/us.jpg", first_air_date: "2011-01-09", origin_country: ["US"], ...extra });
test("matches Chinese edition and season names to the same TV work", () => {
  assert.equal(select(normalize("无耻之徒(美版)第六季"), [tv()]), "https://image.tmdb.org/t/p/w500/us.jpg");
});
test("accepts season year after first air date", () => {
  assert.ok(select(normalize("无耻之徒 第六季 (2016)"), [tv()]));
  assert.equal(select(normalize("无耻之徒 第六季 (2008)"), [tv()]), null);
});
test("requires a movie release year match and avoids remakes", () => {
  const movie = { media_type: "movie", title: "沙丘", release_date: "1984-12-14", poster_path: "/old.jpg" };
  assert.equal(select(normalize("沙丘 (2021)"), [movie]), null);
  assert.equal(select(normalize("沙丘 (1984)"), [movie]), "https://image.tmdb.org/t/p/w500/old.jpg");
});
test("honors US versus UK edition and does not select a different title", () => {
  const uk = tv({ name: "无耻之徒", origin_country: ["GB"], first_air_date: "2004-01-13", poster_path: "/uk.jpg", popularity: 10000 });
  assert.equal(select(normalize("无耻之徒(美版) 第六季"), [uk, tv()]), "https://image.tmdb.org/t/p/w500/us.jpg");
  assert.equal(select(normalize("无耻之徒(英版) 第六季"), [tv()]), null);
  assert.equal(select(normalize("无耻之徒"), [tv({ name: "无耻之徒的故事", original_name: "Something Else" })]), null);
});
test("ignores people, missing posters, malformed paths, and empty input", () => {
  assert.equal(normalize(""), null);
  const query = normalize("无耻之徒");
  assert.equal(select(query, [tv({ media_type: "person" }), tv({ poster_path: null }), tv({ poster_path: "//private/secret" })]), null);
  assert.equal(select(query, null), null);
});
test("does not return a same-name movie for an explicit TV season", () => {
  assert.equal(select(normalize("无耻之徒 第六季"), [tv({ media_type: "movie" })]), null);
});
