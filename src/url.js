/**
 * Normalize and inspect a media/YouTube URL.
 * Automatically prepends `https://` for bare YouTube domains (e.g. `youtube.com/watch?v=...`)
 * and distinguishes true playlist URLs (`/playlist?list=...`) from single video URLs
 * that merely carry a `list=` context parameter (`/watch?v=...&list=...`).
 *
 * @param {string} rawInput
 */
export function parseMediaUrl(rawInput) {
  if (typeof rawInput !== "string") {
    throw new TypeError("URL must be a non-empty string");
  }

  let trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("URL cannot be empty");
  }

  if (trimmed.startsWith("-")) {
    throw new Error(`Invalid URL: "${trimmed}"`);
  }

  if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: "${rawInput}". Provide a full http(s) URL.`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Use http:// or https://.`);
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const isYouTube =
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtu.be" ||
    host === "youtube-nocookie.com";

  const listId = parsed.searchParams.get("list") || null;
  let videoId = parsed.searchParams.get("v") || null;

  if (!videoId && host === "youtu.be") {
    const seg = parsed.pathname.split("/").filter(Boolean)[0];
    if (seg) videoId = seg;
  } else if (!videoId && isYouTube) {
    const parts = parsed.pathname.split("/").filter(Boolean);
    if ((parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") && parts[1]) {
      videoId = parts[1];
    }
  }

  const isPlaylistPath =
    parsed.pathname === "/playlist" || parsed.pathname.startsWith("/playlist/");
  const isPurePlaylist = Boolean(isPlaylistPath || (listId && !videoId));

  return {
    url: parsed.toString(),
    isYouTube,
    videoId,
    playlistId: listId,
    hasListParam: Boolean(listId),
    isPurePlaylist,
  };
}
