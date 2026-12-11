import assert from "node:assert/strict";
import test from "node:test";
import { episodeNumber, selectSubscriptionFiles } from "../src/utils/subscriptionPolicy.ts";

const video = (fileId, fileName) => ({ fileId, fileName, fileType: 1 });

test("recognizes Quark Auto Save style numeric episode labels with 4K suffixes", () => {
  assert.equal(episodeNumber("102_4k.mp4"), 102);
  assert.equal(episodeNumber("101_4K.mkv"), 101);
  assert.equal(episodeNumber("Show.S01_102_4K.mkv"), 102);
  assert.equal(episodeNumber("Show_1_102_4K.mp4"), 102);
  assert.equal(episodeNumber("Show - 103 4K.mp4"), 103);
  assert.equal(episodeNumber(".07.mkv"), 7);
});

test("keeps explicit season, episode, and Chinese patterns ahead of loose fallback", () => {
  assert.equal(episodeNumber("Show.S01E12.1080p.mkv"), 12);
  assert.equal(episodeNumber("Show_EP12_4K.mp4"), 12);
  assert.equal(episodeNumber("Show 第12集 4K.mkv"), 12);
  assert.equal(episodeNumber("Show 12话.mkv"), 12);
  assert.equal(episodeNumber("Show S01 4K.mkv"), undefined);
});

test("does not infer loose episode numbers from quality tags or file sizes", () => {
  for (const name of [
    "Movie.2024.1080p.4K.WEB-DL.mkv",
    "Movie.720p.x265.mkv",
    "Movie.2160p.HDR10.mkv",
    "Movie.10-bit.HEVC.mkv",
    "Movie.31.37GB.mkv",
    "Movie.5.1.AAC.mkv",
    "Movie.4K.mp4",
    "102_4K.txt",
  ]) assert.equal(episodeNumber(name), undefined, name);
});

test("after_episode starts after the cursor and known IDs prevent repeated saves", () => {
  const files = [
    video("ep100", "100_4K.mp4"),
    video("ep101", "101_4K.mkv"),
    video("ep102a", "102_4K.mp4"),
    video("ep102b", "Show.S01E102.1080p.mkv"),
    video("ep103", "103_4K.mkv"),
    { fileId: "folder", fileName: "season 2", fileType: 0 },
  ];
  const state = { policy: "after_episode", startEpisode: 101, episodeCursor: 101 };
  const first = selectSubscriptionFiles(files, state);
  assert.deepEqual(first.selected.map((item) => item.fileId), ["ep102a", "ep102b", "ep103"]);
  assert.equal(first.diagnostics.episodeRecognized, 5);
  assert.equal(first.diagnostics.episodeEligible, 3);
  assert.equal(first.nextEpisodeCursor, 103);
  assert.deepEqual(first.nextKnownFileIds, ["ep102a", "ep102b", "ep103"]);

  const second = selectSubscriptionFiles([...files, video("ep104", "104_4K.mp4")], {
    ...state,
    knownFileIds: first.nextKnownFileIds,
    episodeCursor: first.nextEpisodeCursor,
  });
  assert.deepEqual(second.selected.map((item) => item.fileId), ["ep104"]);
  assert.equal(second.nextEpisodeCursor, 104);
  assert.equal(second.diagnostics.excludedByKnown, 3);
  assert.equal(second.diagnostics.excludedByCursor, 2);
});
