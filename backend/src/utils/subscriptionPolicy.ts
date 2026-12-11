import type { ShareInfoItem } from "../types/cloud";

export type SubscriptionPolicy = "all_new" | "latest_episode" | "after_episode" | "since_scan";
export interface PolicyState {
  policy?: SubscriptionPolicy;
  nameRegex?: string;
  knownFileIds?: string[];
  knownFileVersions?: Record<string, string>;
  episodeCursor?: number;
  startEpisode?: number;
  lastSuccessfulScanAt?: Date | string | null;
}

export function episodeNumber(name: string): number | undefined {
  const explicit = name.match(/S\d{1,3}[ ._-]*E(\d{1,5})(?!\d)/i)
    || name.match(/(?:第\s*)?(\d{1,5})\s*[集话話期]/i)
    || name.match(/(?:^|[^A-Za-z])(?:EP?|episode)[ ._-]*(\d{1,5})(?!\d)/i);
  if (explicit) return Number(explicit[1]);

  // Some shares encode seasons as S01_102_4K and use the remaining number as
  // the episode, without an E/EP marker.
  const seasonDelimited = name.match(/[Ss]\d{1,2}[ ._-]+(?:[EePpXx][ ._-]*)?(\d{1,3})(?!\d)/);
  if (seasonDelimited && !/^[Kk](?:\b|[Hh][Qq])/.test(name.slice(seasonDelimited.index! + seasonDelimited[0].length))) {
    return Number(seasonDelimited[1]);
  }

  // Follow Quark Auto Save's $TV convention for loosely labelled video files:
  // accept a short number at the start or after a common separator, such as
  // 102_4K.mp4. Keep this fallback video-only and reject release/quality tags.
  if (!/\.(?:mkv|mp4|avi|mov|ts|m4v|wmv|webm|mpg|mpeg|m2ts|flv)$/i.test(name)) return undefined;
  const excluded = new Set([264, 265, 480, 576, 720, 1080, 1440, 2160, 4320]);
  const numericCandidates = /(?:^|[._\-( ])(\d{1,3})(?!\d)/g;
  let candidate: RegExpExecArray | null;
  let inferredEpisode: number | undefined;
  while ((candidate = numericCandidates.exec(name))) {
    const episode = Number(candidate[1]);
    const end = numericCandidates.lastIndex;
    const suffix = name.slice(end);
    if (episode < 1 || excluded.has(episode)) continue;
    if (candidate.index > 0 && name[candidate.index] === "." && /\d/.test(name[candidate.index - 1])) continue;
    // Do not read 4K/8K, 3D, 10-bit, decimal file sizes, or decimal audio
    // channels as episode labels.
    if (/^(?:[Kk](?:\b|[Hh][Qq])|[Dd]\b|[-_. ]?[Bb]it\b|(?:GB|GIB|MB|MIB|TB)\b)/i.test(suffix)) continue;
    if (/^\.\d/.test(suffix)) continue;
    // Names often start with a season/part number (for example Show_1_102_4K).
    // The episode is typically the last valid number before the quality tags.
    inferredEpisode = episode;
  }
  return inferredEpisode;
}

export function selectSubscriptionFiles(files: ShareInfoItem[], state: PolicyState) {
  const policy = state.policy || "all_new";
  const matcher = state.nameRegex?.trim() ? new RegExp(state.nameRegex, "i") : null;
  // Child folders are navigation targets, not transfer candidates.
  const fileCandidates = files.filter((file) => Number(file.fileType) !== 0);
  const candidates = fileCandidates.filter((file) => !matcher || matcher.test(file.fileName));
  const known = new Set(state.knownFileIds || []);
  const versions = state.knownFileVersions || {};
  const cutoff = state.lastSuccessfulScanAt ? new Date(state.lastSuccessfulScanAt).getTime() : 0;
  const cursor = Math.max(state.startEpisode || 0, state.episodeCursor || 0);
  const unknownEpisodeNames = candidates
    .filter((file) => episodeNumber(file.fileName) === undefined)
    .slice(0, 8)
    .map((file) => file.fileName);
  const episodeRecognized = candidates.filter((file) => episodeNumber(file.fileName) !== undefined).length;
  const knownExcluded = candidates.filter((file) => known.has(file.fileId)).length;
  let selected = candidates.filter((file) => !known.has(file.fileId));
  let cursorExcluded = 0;
  let episodeEligible = 0;
  let explanation = "首次转存全部匹配项目；以后只转存未保存过的文件 ID。";
  if (policy === "since_scan") {
    // First successful scan establishes a baseline. No existing files are transferred.
    selected = cutoff ? candidates.filter((file) => {
      const changed = file.updatedAt ? file.updatedAt > cutoff && versions[file.fileId] !== String(file.updatedAt) : false;
      return !known.has(file.fileId) || changed;
    }) : [];
    explanation = cutoff ? "选择上次成功扫描后新增或修改的项目；缺少更新时间时按新文件 ID 判断。" : "首次只记录现有项目作为基线，不转存；下次开始追新。";
  } else if (policy === "latest_episode" || policy === "after_episode") {
    const numbered = selected.map((file) => ({ file, episode: episodeNumber(file.fileName) }))
      .filter((entry): entry is { file: ShareInfoItem; episode: number } => entry.episode !== undefined && entry.episode > cursor);
    cursorExcluded = selected.filter((file) => {
      const episode = episodeNumber(file.fileName);
      return episode !== undefined && episode <= cursor;
    }).length;
    episodeEligible = numbered.length;
    const latest = Math.max(0, ...numbered.map((entry) => entry.episode));
    selected = numbered.filter((entry) => policy === "after_episode" || entry.episode === latest).map((entry) => entry.file);
    explanation = policy === "latest_episode" ? "仅转存高于已保存集数的最新一集；同集不同版本一起转存。" : `转存集数大于 ${cursor} 的所有新集，成功后自动推进集数。`;
    if (candidates.length && episodeRecognized === 0) explanation += " 当前目录未识别到集数，请选择剧集目录或调整文件名规则。";
  }
  const observedIds = policy === "since_scan" ? candidates.map((file) => file.fileId) : selected.map((file) => file.fileId);
  const observedVersions = Object.fromEntries(candidates.filter((file) => file.updatedAt).map((file) => [file.fileId, String(file.updatedAt)]));
  return {
    selected,
    explanation,
    matched: candidates.length,
    diagnostics: {
      total: files.length,
      folders: files.filter((file) => Number(file.fileType) === 0).length,
      files: files.filter((file) => Number(file.fileType) !== 0).length,
      excludedByName: fileCandidates.length - candidates.length,
      episodeRecognized,
      episodeUnrecognized: candidates.length - episodeRecognized,
      episodeEligible,
      excludedByKnown: knownExcluded,
      excludedByCursor: cursorExcluded,
      unknownEpisodeNames,
      baselineOnly: policy === "since_scan" && !cutoff,
    },
    nextKnownFileIds: [...new Set([...(state.knownFileIds || []), ...observedIds])],
    nextKnownFileVersions: { ...versions, ...observedVersions },
    nextEpisodeCursor: Math.max(cursor, ...selected.map((file) => episodeNumber(file.fileName) || 0)),
  };
}
