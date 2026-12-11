export interface PosterQuery {
  title: string;
  year?: string;
  hasSeason: boolean;
  edition?: "US" | "GB";
  cacheKey: string;
}

const number = "[0-9一二三四五六七八九十百零〇两]+";
const seasonPattern = new RegExp("(?:第\\s*)?" + number + "(?:\\s*[-~—至到]\\s*" + number + ")?\\s*季|(?:全|共)\\s*" + number + "\\s*季|(?<![A-Za-z0-9])S\\d{1,2}(?:\\s*[-~—至]\\s*S?\\d{1,2})?(?:[ ._-]*E\\d{1,3})?(?![A-Za-z0-9])", "gi");
const episodePattern = new RegExp("(?:第|全|共|更新至|更至)\\s*" + number + "(?:\\s*[-~—至到]\\s*" + number + ")?\\s*[集话]|(?<![A-Za-z0-9])(?:EP?|EPISODE)[ ._-]*\\d{1,3}(?![A-Za-z0-9])", "gi");
const comparable = (value: string) => value.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
const drive = "(?:夸克(?:网盘)?|百度(?:网盘)?|阿里(?:云盘|网盘)?|115(?:网盘)?|UC(?:网盘)?|天翼(?:云盘)?|迅雷(?:云盘|网盘)?|123云盘|移动云盘|PikPak|Quark|AliyunDrive|AliPan)";
const label = new RegExp("^(?:" + drive + "(?:资源|分享|资源分享)?|美剧|英剧|日剧|韩剧|国产剧|国剧|电视剧|电影|剧集|合集|全集|完结|全季|全剧终|美版|英版|美国版|英国版|豆瓣[ :：]*[0-9.]+|(?:4K|HDR|DOLBY|REMUX|1080P|2160P|720P|蓝光|中字|双语|国语|中英字幕|简繁字幕|中文字幕|高清|高码率)(?:[ /+_.-]*(?:4K|HDR|DOLBY|REMUX|1080P|2160P|720P|蓝光|中字|双语|国语|中英字幕|简繁字幕|中文字幕|高清|高码率))*)$", "i");

/** Normalize release metadata, without deleting numbers which belong to a work title. */
export function normalizePosterQuery(value: string, explicitYear?: string): PosterQuery | null {
  let title = String(value || "").slice(0, 1000).normalize("NFKC")
    .replace(/<[^>]*>/g, "").replace(/&amp;/gi, "&").replace(/&(?:nbsp|quot|#39);/gi, " ");
  const edition = /(?:美版|美国版|美剧)/.test(title) ? "US" : /(?:英版|英国版|英剧)/.test(title) ? "GB" : undefined;
  seasonPattern.lastIndex = 0;
  const hasSeason = seasonPattern.test(title);
  seasonPattern.lastIndex = 0;
  let year = /^(?:19|20)\d{2}$/.test(explicitYear || "") ? explicitYear : undefined;
  // A bare/numeric-leading title (1984, 2001: A Space Odyssey) is not a release year.
  title = title.replace(/[[(【]\s*((?:19|20)\d{2})\s*[)\]】]/g, (_match, found: string) => {
    if (!year) year = found;
    return " ";
  });
  title = title.replace(/(^|[\s._])((?:19|20)\d{2})(?=$|[\s._()[\]【】-])/g, (match, before: string, found: string, offset: number) => {
    if (!title.slice(0, offset).trim()) return match;
    if (!year) year = found;
    return before || " ";
  });
  title = title.replace(/[[(【]([^()[\]【】]*)[)\]】]/g, (_match, inside: string) => label.test(inside.trim()) ? " " : " " + inside + " ");
  title = title.replace(seasonPattern, " ").replace(episodePattern, " ")
    .replace(/(?:美版|美国版|英版|英国版)/g, " ")
    .replace(new RegExp("^\\s*(?:" + drive + "(?:资源|分享|资源分享)?(?:\\s+|[:：|｜/—-]))+", "i"), " ")
    .replace(new RegExp("(?:\\s+|[:：|｜/—-])" + drive + "(?:资源|分享|资源分享)?\\s*$", "i"), " ")
    .replace(/^(?:美剧|英剧|日剧|韩剧|国产剧|电视剧|电影)[\s:：|｜-]+/, "")
    .replace(/(?<![A-Za-z0-9])(?:2160P|1080P|720P|4K|8K|WEB[- ._]?DL|WEBRIP|BLU[- ._]?RAY|REMUX|HDR10?\+?|DOLBY|DV|HEVC|[XH][ .]?26[45]|AAC(?:[-_. ]?LC)?(?:[ ._-]?[257]\.[01])?)(?![A-Za-z0-9])/gi, " ")
    .replace(/\b\d+(?:\.\d+)?\s*(?:TB|GB|MB|GIB|MIB)\b/gi, " ")
    .replace(/(?:中文字幕|中英(?:双语)?字幕|简繁字幕|中字字幕|中字|双语|国语|蓝光|高清|高码率|全集|合集|全季|全剧终|完结|持续更新|更新中)/g, " ")
    .replace(new RegExp("(?:全|共)\\s*" + number + "\\s*$"), " ")
    .replace(/\s+[-|｜]\s+.*$/, "")
    .replace(/[\p{So}\p{Cs}]/gu, " ")
    .replace(/[._]/g, " ")
    .replace(/^[\s|｜:：/—–-]+|[\s|｜:：/—–-]+$/g, "")
    .replace(/\s+/g, " ").trim().slice(0, 160);
  if (!title || !comparable(title)) return null;
  return { title, year, hasSeason, edition, cacheKey: [comparable(title), year || "", hasSeason ? "tv" : "", edition || ""].join("|") };
}

/** Require an exact work title after metadata cleanup; never use a substring match. */
export function selectPosterUrl(query: PosterQuery, results: unknown): string | null {
  if (!Array.isArray(results)) return null;
  const wanted = comparable(query.title);
  let selected: { path: string; score: number } | undefined;
  for (const item of results) {
    if (!item || !["movie", "tv"].includes(item.media_type) || !/^\/[a-zA-Z0-9._-]+$/.test(item.poster_path || "")) continue;
    if (query.hasSeason && item.media_type !== "tv") continue;
    const titles = [item.title, item.name, item.original_title, item.original_name].filter((entry): entry is string => typeof entry === "string");
    if (!titles.some((entry) => {
      const normalized = normalizePosterQuery(entry);
      return comparable(entry) === wanted || (normalized && comparable(normalized.title) === wanted);
    })) continue;
    const country = Array.isArray(item.origin_country) ? item.origin_country : [];
    const namedEdition = titles.map((entry) => normalizePosterQuery(entry)?.edition).find(Boolean);
    if (query.edition && ((country.length && !country.includes(query.edition)) || (namedEdition && namedEdition !== query.edition))) continue;
    const releaseYear = String(item.release_date || item.first_air_date || "").slice(0, 4);
    const exactYear = query.year && releaseYear === query.year;
    // A later season may have a different year from the show's first air date.
    if (query.year && !exactYear && !(query.hasSeason && item.media_type === "tv" && /^(?:19|20)\d{2}$/.test(releaseYear) && releaseYear < query.year)) continue;
    let score = (titles.some((entry) => comparable(entry) === wanted) ? 20 : 0) + (exactYear ? 100 : 0);
    if (query.hasSeason) score += item.media_type === "tv" ? 50 : -50;
    if (query.edition && (country.includes(query.edition) || namedEdition === query.edition)) score += 40;
    score += Math.min(10, Math.max(0, Number(item.popularity) || 0) / 100);
    if (!selected || score > selected.score) selected = { path: item.poster_path, score };
  }
  return selected ? "https://image.tmdb.org/t/p/w500" + selected.path : null;
}
