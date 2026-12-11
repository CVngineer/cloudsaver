import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import { createRequire } from "node:module";
const ts = createRequire(new URL("../../frontend/package.json", import.meta.url))("typescript");
const dependencies = { "node:crypto": crypto, "./PansouService": { PansouService: class {} } };
const module = { exports: {} };
const source = fs.readFileSync(new URL("../src/services/SubscriptionSourceSearchService.ts", import.meta.url), "utf8");
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: 7, module: 1, esModuleInterop: true } }).outputText, {
  module, exports: module.exports, URL,
  require(name) { if (!(name in dependencies)) throw new Error("Unexpected dependency: " + name); return dependencies[name]; },
});
const { SubscriptionSourceSearchService, SubscriptionSourceSearchError, canonicalSubscriptionShareUrl, normalizeManualSourceSearchRequest } = module.exports;
const share = id => "https://pan.quark.cn/s/" + id;
const config = patch => ({ enabled: false, keyword: "沙丘 2021", expectedTitle: "沙丘", year: 2021, ...patch });
const row = (work_title, id, patch = {}) => ({ work_title, url: share(id), ...patch });
const clone = value => JSON.parse(JSON.stringify(value));
function harness(response) {
  const calls = [];
  return { calls, service: new SubscriptionSourceSearchService({ search: async input => { calls.push(clone(input)); return response; } }) };
}
async function searchRows(rows, patch = {}, existingShareUrls = []) {
  const h = harness({ merged_by_type: { quark: rows } });
  return clone(await h.service.search({ search: config(patch), existingShareUrls }));
}

test("candidate discovery forces Quark/all, allows manual search while automatic search is disabled, and does no transfers", async () => {
  const h = harness({ merged_by_type: { quark: [row("沙丘 (2021) 1080P 中字", "film2021", { password: "a1b2", source: "source-one" })] } });
  const results = clone(await h.service.search({ search: config({ keyword: "  沙丘 2021  " }) }));
  assert.deepEqual(h.calls, [{ keyword: "沙丘 2021", cloudTypes: ["quark"], res: "all" }]);
  assert.equal(results.length, 1);
  assert.equal(results[0].confidence, "strict");
  assert.equal(results[0].receiveCode, "a1b2");
  assert.equal(results[0].source, "source-one");
  assert.equal(results[0].sourceFolderId, "0");
  assert.equal(results[0].sourceFolderName, "分享根目录");
  assert.match(results[0].id, /^[0-9a-f]{24}$/);
  assert.match(results[0].reason, /仍需人工确认/);
  assert.deepEqual(results[0].sources, [{ source: "source-one" }]);
  assert.deepEqual(Object.keys(results[0]).sort(), ["confidence", "id", "reason", "receiveCode", "shareUrl", "source", "sourceFolderId", "sourceFolderName", "sources", "title"]);
});

test("PanSou result records retain work titles and canonicalize share URLs", async () => {
  const h = harness({ data: { results: [{ title: "沙丘 (2021)", work_title: "沙丘", links: [{ type: "quark", url: share("samefilm") + "?pwd=a1b2#ignored", password: "a1b2" }, { type: "quark", url: share("secondfilm") }] }], merged_by_type: { quark: [row("沙丘 (2021)", "samefilm", { password: "a1b2" }), row("沙丘 (2021)", "secondfilm")] } } });
  const result = clone(await h.service.search({ search: config() }));
  assert.equal(result.length, 2);
  assert.equal(result.find(item => item.shareUrl === share("samefilm")).confidence, "strict");
  assert.equal(result.find(item => item.shareUrl === share("samefilm")).title, "沙丘");
  assert.equal(result.some(item => /[?#]/.test(item.shareUrl)), false);
});

test("manual search retains same-share and title-variant records, while preferring PanSou results over its merged representation", async () => {
  const repeated = { type: "quark", url: share("repeat01") };
  const h = harness({ results: [
    { title: "沙丘 (2021)", channel_name: "频道一", links: [repeated] },
    { title: "沙丘 (2021)", channel_name: "频道一", links: [repeated] },
    { title: "沙丘2 (2021)", source: "plugin:variant", links: [repeated] },
    { links: [{ type: "quark", url: share("untitled1") }] },
  ], merged_by_type: { quark: [row("沙丘 (2021)", "repeat01"), row("沙丘 (2021)", "merged01")] } });
  const result = clone(await h.service.search({ search: config(), preserveSearchHits: true }));
  assert.equal(result.length, 4);
  assert.deepEqual(result.map(item => item.shareUrl), [share("repeat01"), share("repeat01"), share("repeat01"), share("untitled1")]);
  assert.equal(new Set(result.map(item => item.id)).size, result.length);
  assert.equal(result[0].title, "沙丘 (2021)");
  assert.equal(result[2].title, "沙丘2 (2021)");
  assert.equal(result[2].confidence, "candidate");
  assert.match(result[2].reason, /名称与设定作品名不完全一致/);
  assert.equal(result[3].title, "未命名候选");
  assert.match(result[3].reason, /未提供资源名称/);
  assert.deepEqual(result[0].sources, [{ channel: "频道一" }]);
});

test("manual candidate list keeps the PanSou order and caps duplicate records at fifty", async () => {
  const rows = Array.from({ length: 80 }, (_, index) => ({
    title: "沙丘 " + index,
    links: [{ type: "quark", url: share("sameentry") }],
  }));
  const result = clone(await harness({ results: rows }).service.search({ search: config(), preserveSearchHits: true }));
  assert.equal(result.length, 50);
  assert.equal(result[0].title, "沙丘 0");
  assert.equal(result[49].title, "沙丘 49");
  assert.equal(new Set(result.map(item => item.id)).size, 50);
  assert.equal(new Set(result.map(item => item.shareUrl)).size, 1);
});

test("only exact HTTPS pan.quark.cn share paths pass; external, credential-bearing and disguised URLs fail", async () => {
  const bad = ["http://pan.quark.cn/s/abcd", "https://evil.test/s/abcd", "https://pan.quark.cn.evil.test/s/abcd", "https://pan.quark.cn@evil.test/s/abcd", "https://user:pass@pan.quark.cn/s/abcd", "https://pan.quark.cn:8443/s/abcd", "https://pan.quark.cn/s/abcd/extra", "https://pan.quark.cn/s/%2e%2e", "https://pan.quark.cn/s/ab%63d", "https://pan.quark.cn/s/../s/abcd", "https://pan.quark.cn/share/abcd", "https://pan.quark.cn/s/abc", "javascript:alert(1)", "magnet:?xt=urn:btih:abcd", share("abcd") + "\r\nX-Test:yes"];
  for (const url of bad) assert.equal(canonicalSubscriptionShareUrl(url), null, url);
  assert.equal(canonicalSubscriptionShareUrl("https://PAN.QUARK.CN:443/s/abcd/?pwd=1234#list"), share("abcd"));
  assert.equal((await searchRows(bad.map(url => row("沙丘 (2021)", "unused", { url })))).length, 0);
});

test("non-Quark providers and existing primary or backup shares are excluded regardless of query strings", async () => {
  const result = await searchRows([row("沙丘 (2021)", "primary1"), row("沙丘 (2021)", "backup01"), row("沙丘 (2021)", "otherone", { disk_type: "baidu" }), row("沙丘 (2021)", "newshare")], {}, [share("primary1") + "?pwd=old1", share("backup01") + "/#list"]);
  assert.deepEqual(result.map(item => item.shareUrl), [share("newshare")]);
});

test("complete normalized work-title equality never accepts substrings, sequels or unrelated dash subtitles", async () => {
  const titles = ["沙丘2 (2021)", "沙丘的故事 (2021)", "沙丘 - 银河帝国 (2021)", "我爱沙丘 (2021)", "沙丘电影解说 (2021)"];
  const result = await searchRows(titles.map((title, i) => row(title, "mismatch" + i)).concat(row("【夸克网盘】沙丘.2021.1080P", "correct1")));
  assert.deepEqual(result.map(item => item.shareUrl), [share("correct1")]);
  assert.equal(result[0].confidence, "strict");
});

test("missing and conflicting remake years remain manual candidates", async () => {
  const result = await searchRows([row("沙丘", "unknown1"), row("沙丘 (1984)", "oldfilm1"), row("沙丘 (2021)", "newfilm1")]);
  assert.equal(result[0].shareUrl, share("newfilm1"));
  assert.equal(result[0].confidence, "strict");
  assert.match(result.find(item => item.shareUrl === share("unknown1")).reason, /缺少年份/);
  assert.equal(result.find(item => item.shareUrl === share("oldfilm1")).confidence, "candidate");
  assert.match(result.find(item => item.shareUrl === share("oldfilm1")).reason, /年份.*不一致/);
  const noIdentity = await searchRows([row("沙丘", "barefilm")], { year: undefined });
  assert.equal(noIdentity[0].confidence, "candidate");
});

test("season numbers require exact Chinese or Sxx evidence; other seasons, missing seasons and multi-season packs need review", async () => {
  const patch = { keyword: "无耻之徒 第六季", expectedTitle: "无耻之徒", year: 2016, season: 6 };
  const titles = ["无耻之徒第六季 (2016)", "无耻之徒 S06E01 (2016)", "无耻之徒第七季 (2016)", "无耻之徒 (2016)", "无耻之徒 S01-S06 (2016)", "无耻之徒 全六季 (2016)"];
  const result = await searchRows(titles.map((title, i) => row(title, "season00" + i)), patch);
  assert.equal(result.length, 6);
  assert.equal(result.filter(item => item.confidence === "strict").length, 2);
  for (const i of [2, 3, 4, 5]) assert.equal(result.find(item => item.shareUrl === share("season00" + i)).confidence, "candidate");
  const inferred = await searchRows([row(titles[0], "inferred")], { ...patch, expectedTitle: "无耻之徒第六季 (2016)", year: undefined, season: undefined });
  assert.equal(inferred[0].confidence, "strict");
});

test("numeric work titles are preserved while release years can still be matched", async () => {
  for (const [expectedTitle, title, year] of [["1984", "1984 (2020) 1080P", 2020], ["Wonder Woman 1984", "Wonder.Woman.1984.2020.1080P", 2020], ["2001: A Space Odyssey", "2001 A Space Odyssey (1968)", 1968]]) {
    const result = await searchRows([row(title, "numeric1")], { expectedTitle, keyword: expectedTitle, year });
    assert.equal(result.length, 1, expectedTitle);
    assert.equal(result[0].confidence, "strict", expectedTitle);
  }
  assert.equal((await searchRows([row("Wonder Woman (1984)", "wrongnum")], { expectedTitle: "Wonder Woman 1984", year: 1984 })).length, 0);
});

test("US and UK versions cannot be treated as the same strict TV work", async () => {
  const result = await searchRows([row("无耻之徒 (美版) 第六季 (2016)", "usshow01"), row("无耻之徒 (英版) 第六季 (2016)", "ukshow01"), row("无耻之徒 第六季 (2016)", "unknownv")], { expectedTitle: "无耻之徒(美版)", year: 2016, season: 6 });
  assert.equal(result.find(item => item.shareUrl === share("usshow01")).confidence, "strict");
  assert.equal(result.find(item => item.shareUrl === share("ukshow01")).confidence, "candidate");
  assert.equal(result.find(item => item.shareUrl === share("unknownv")).confidence, "candidate");
});

test("metadata disagreement between work_title and the release title never upgrades a candidate", async () => {
  const result = await searchRows([row("沙丘", "conflict1", { title: "沙丘 (1984)" }), row("沙丘 (2021)", "conflict2", { title: "沙丘 (1984)" }), row("沙丘 (2021)", "conflict3", { title: "银河帝国 (2021)" })]);
  assert.equal(result.length, 3);
  assert.equal(result.every(item => item.confidence === "candidate"), true);
});

test("duplicate URLs cannot hide conflicting titles, years or receive codes behind a strict hit", async () => {
  for (const rows of [
    [row("沙丘 (2021)", "sameurl1"), row("银河帝国 (2021)", "sameurl1")],
    [row("银河帝国 (2021)", "sameurl1"), row("沙丘 (2021)", "sameurl1")],
    [row("沙丘 (2021)", "sameurl1"), row("沙丘 (1984)", "sameurl1")],
    [row("沙丘 (2021)", "sameurl1", { password: "aaaa" }), row("沙丘 (2021)", "sameurl1", { password: "bbbb" })],
  ]) {
    const result = await searchRows(rows);
    assert.equal(result.length, 1);
    assert.equal(result[0].confidence, "candidate");
  }
  const code = await searchRows([row("沙丘 (2021)", "codefill"), row("沙丘 (2021)", "codefill", { password: "a1b2" })]);
  assert.equal(code[0].receiveCode, "a1b2");
  assert.equal(code[0].confidence, "strict");
});

test("punctuation and technical metadata cleanup preserves the complete English title", async () => {
  const result = await searchRows([row("Spider-Man 2 (2004) WEB-DL AAC 5.1 中字", "spidert2"), row("Spider-Man (2004)", "spidert1")], { keyword: "Spider-Man 2", expectedTitle: "Spider-Man 2", year: 2004 });
  assert.equal(result.length, 1);
  assert.equal(result[0].shareUrl, share("spidert2"));
  assert.equal(result[0].confidence, "strict");
});

test("known animation categories and update suffixes match the work without dropping meaningful subtitles", async () => {
  const titles = ["【动漫】斗破苍穹年番.更218", "【国漫】斗破苍穹 季番 更新至218", "动漫：斗破苍穹年番.更218.2022.1080P"];
  const result = await searchRows(titles.map((title, index) => row(title, `anime00${index}`)), { keyword: "斗破苍穹", expectedTitle: "斗破苍穹", year: undefined });
  assert.equal(result.length, 3);
  assert.equal((await searchRows([row("【动漫】斗破苍穹 - 缘起.更218", "subtitle")], { keyword: "斗破苍穹", expectedTitle: "斗破苍穹", year: undefined })).length, 0);
  const subtitle = await searchRows([row("【动漫】斗破苍穹 - 缘起.更218", "subtitle")], { keyword: "斗破苍穹 缘起", expectedTitle: "斗破苍穹 - 缘起", year: undefined });
  assert.equal(subtitle.length, 1);
});

test("manual request conditions are strict, temporary, normalized and allow a blank keyword fallback", () => {
  assert.equal(normalizeManualSourceSearchRequest(undefined), undefined);
  assert.equal(normalizeManualSourceSearchRequest({}), undefined);
  const request = { search: { keyword: "  ", expectedTitle: "  沙丘  ", year: 2021, season: 0 } };
  const before = clone(request);
  assert.deepEqual(clone(normalizeManualSourceSearchRequest(request)), { enabled: false, keyword: "沙丘", expectedTitle: "沙丘", year: 2021, season: 0 });
  assert.deepEqual(request, before);
  assert.equal(normalizeManualSourceSearchRequest({ search: { expectedTitle: "沙丘" } }).keyword, "沙丘");
  assert.equal(normalizeManualSourceSearchRequest({ search: { keyword: "沙丘 2021", expectedTitle: "沙丘" } }).keyword, "沙丘 2021");
  for (const request of [null, [], "bad", { enabled: true }, { search: undefined }, { search: null }, { search: [] }, { search: { enabled: true, expectedTitle: "沙丘" } }, { search: { expectedTitle: "沙丘", ignored: "x" } }, { search: { expectedTitle: "沙丘" }, shareUrl: share("other") }, { search: { expectedTitle: "" } }, { search: { expectedTitle: "!!!" } }, { search: { expectedTitle: "【动漫】年番.更218" } }, { search: { expectedTitle: "a".repeat(161) } }, { search: { expectedTitle: "沙丘", keyword: 42 } }, { search: { expectedTitle: "沙丘", keyword: "a".repeat(161) } }, { search: { expectedTitle: "沙丘\u0000" } }, { search: { expectedTitle: "沙丘", keyword: "x\nsecret" } }, { search: { expectedTitle: "沙丘", year: "2021" } }, { search: { expectedTitle: "沙丘", year: 1799 } }, { search: { expectedTitle: "沙丘", year: 2200 } }, { search: { expectedTitle: "沙丘", season: "1" } }, { search: { expectedTitle: "沙丘", season: -1 } }, { search: { expectedTitle: "沙丘", season: 100 } }, { search: { expectedTitle: "沙丘 (1984)", year: 2021 } }, { search: { expectedTitle: "无耻之徒 第六季", season: 7 } }]) {
    assert.throws(() => normalizeManualSourceSearchRequest(request), error => error instanceof SubscriptionSourceSearchError && error.code === "SOURCE_SEARCH_INVALID");
  }
});

test("NFKC expansion and full-width unsafe characters cannot bypass temporary search validation", async () => {
  const h = harness({});
  for (const text of ["\ufb03".repeat(54), "\uff1cscript\uff1e", "沙丘\u200b"]) {
    assert.ok(text.length <= 160);
    for (const field of ["keyword", "expectedTitle"]) {
      assert.throws(() => normalizeManualSourceSearchRequest({ search: { keyword: "沙丘", expectedTitle: "沙丘", [field]: text } }), error => error.code === "SOURCE_SEARCH_INVALID");
      await assert.rejects(h.service.search({ search: config({ [field]: text }) }), error => error.code === "SOURCE_SEARCH_INVALID");
    }
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(clone(normalizeManualSourceSearchRequest({ search: { keyword: "Ｓｈｏｗ", expectedTitle: "Ｓｈｏｗ", year: 1800, season: 99 } })), { enabled: false, keyword: "Show", expectedTitle: "Show", year: 1800, season: 99 });
});

test("malformed search data, arbitrary notes and executable-looking text never become title evidence", async () => {
  for (const response of [null, [], "bad", { results: [null, 42], merged_by_type: { quark: null } }]) {
    assert.deepEqual(clone(await harness(response).service.search({ search: config() })), []);
  }
  const result = await searchRows([row("<script>沙丘</script> (2021)", "script01"), { url: share("notes001"), note: "沙丘 (2021)" }, row("沙丘\u0000 (2021)", "control1"), row("沙丘 (2021)", "safecode", { password: "x\r\nHeader:evil", source: "<script>" })]);
  assert.equal(result.length, 1);
  assert.equal(result[0].receiveCode, "");
  assert.equal(result[0].source, "PanSou");
});

test("candidate output includes more than twenty unique matches up to fifty, sorts strict first and keeps stable IDs", async () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i % 2 ? "沙丘 (2021)" : "沙丘", "bounded" + String(i).padStart(3, "0")));
  const first = await searchRows(rows), second = await searchRows([...rows].reverse());
  assert.equal(first.length, 50);
  assert.equal(first.slice(0, 40).every(item => item.confidence === "strict"), true);
  assert.equal(first.slice(40).every(item => item.confidence === "candidate"), true);
  assert.equal(new Set(first.map(item => item.shareUrl)).size, 50);
  assert.deepEqual(first, second);
});

test("a supply below twenty remains truthful and unrelated or existing shares are not used to fill it", async () => {
  const result = await searchRows([
    ...Array.from({ length: 23 }, (_, index) => row("别的作品 (2021)", "unrelated" + index)),
    row("沙丘 (2021)", "existing1"), row("沙丘 (2021)", "realhit1"), row("沙丘 (2021)", "realhit1"),
  ], {}, [share("existing1")]);
  assert.equal(result.length, 1);
  assert.equal(result[0].shareUrl, share("realhit1"));
});

test("explicit plugin and channel metadata merge across duplicate result records", async () => {
  const h = harness({
    results: [
      { title: "沙丘 (2021)", source: "telegram", channel_name: "电影频道", channel_id: -10012345, links: [{ type: "quark", url: share("sourcemerge"), plugin_name: "channel-search" }] },
      row("沙丘 (2021)", "sourcemerge", { source: "plugin:pansearch", plugin: "pansearch" }),
      row("沙丘 (2021)", "sourcemerge", { source: "plugin:pansearch", plugin: "pansearch" }),
      row("沙丘 (2021)", "sourcemerge", { source: "tg:media-channel", channel: { title: "资源频道", id: "media-channel" } }),
    ],
    merged_by_type: { quark: [row("沙丘 (2021)", "sourcemerge")] },
  });
  const result = clone(await h.service.search({ search: config() }));
  assert.equal(result.length, 1);
  assert.ok(result[0].sources.some(source => source.plugin === "channel-search" && source.channel === "电影频道" && source.channelId === "-10012345"));
  assert.equal(result[0].sources.filter(source => source.plugin === "pansearch").length, 1);
  assert.ok(result[0].sources.some(source => source.channel === "资源频道" && source.channelId === "media-channel"));
});

test("source prefixes can identify plugins but opaque IDs cannot fabricate missing provenance", async () => {
  const result = await searchRows([
    row("沙丘 (2021)", "prefixplugin", { source: "plugin:real-plugin" }),
    row("沙丘 (2021)", "prefixchannel", { source: "tg:real-channel" }),
    row("沙丘 (2021)", "noorigin", { unique_id: "plugin-guessed-123", id: "plugin-guess-again" }),
    row("沙丘 (2021)", "camelcase", { pluginName: "camel-plugin", channelName: "驼峰频道", channelId: "channel-id" }),
  ]);
  assert.ok(result.find(item => item.shareUrl === share("prefixplugin")).sources.some(source => source.plugin === "real-plugin"));
  assert.ok(result.find(item => item.shareUrl === share("prefixchannel")).sources.some(source => source.channel === "real-channel"));
  assert.deepEqual(result.find(item => item.shareUrl === share("noorigin")).sources, []);
  assert.equal(result.find(item => item.shareUrl === share("noorigin")).source, "PanSou");
  assert.deepEqual(result.find(item => item.shareUrl === share("camelcase")).sources, [{ plugin: "camel-plugin", channel: "驼峰频道", channelId: "channel-id" }]);
});

test("provenance is bounded, deduplicated and excludes unsafe text, credential-like labels and URL queries", async () => {
  const result = await searchRows([
    ...Array.from({ length: 35 }, (_, index) => row("沙丘 (2021)", "boundedsource", { plugin_name: "plugin-" + index })),
    row("沙丘 (2021)", "badsource", { source: "Authorization=Bearer secret", plugin_name: "<script>", channel_name: "channel\nheader", channel_id: "x".repeat(121) }),
    row("沙丘 (2021)", "queryurl", { source: "https://example.test/search?token=private", plugin: "\ufb03".repeat(41), channel: "\uff1cscript\uff1e" }),
  ]);
  assert.equal(result.find(item => item.shareUrl === share("boundedsource")).sources.length, 12);
  for (const id of ["badsource", "queryurl"]) {
    const item = result.find(value => value.shareUrl === share(id));
    assert.deepEqual(item.sources, []);
    assert.equal(item.source, "PanSou");
  }
  assert.equal(/secret|private|Authorization|script|header/.test(JSON.stringify(result)), false);
});

test("invalid configuration is rejected before PanSou access and transport exceptions remain fixed and private", async () => {
  const h = harness({});
  for (const patch of [{ expectedTitle: "" }, { keyword: "" }, { expectedTitle: "x\nsecret" }, { keyword: "x".repeat(161) }, { enabled: "false" }, { year: "2021" }, { year: 1799 }, { season: "6" }, { season: 100 }, { season: -1 }, { expectedTitle: "沙丘 (1984)", year: 2021 }, { expectedTitle: "无耻之徒 第六季", season: 7 }]) {
    await assert.rejects(h.service.search({ search: config(patch) }), error => error instanceof SubscriptionSourceSearchError && error.code === "SOURCE_SEARCH_INVALID");
  }
  await assert.rejects(h.service.search({ search: config(), existingShareUrls: Array(101).fill(share("existing")) }), error => error.code === "SOURCE_SEARCH_INVALID");
  assert.equal(h.calls.length, 0);
  const failed = new SubscriptionSourceSearchService({ search: async () => { throw new Error("Cookie=private; Authorization=secret; http://internal"); } });
  await assert.rejects(failed.search({ search: config() }), error => error.code === "SOURCE_SEARCH_FAILED" && !/private|secret|Cookie|internal/.test(error.message));
});
