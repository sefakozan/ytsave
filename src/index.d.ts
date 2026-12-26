export type VideoFormat = "mp4" | "webm" | "mkv";
export type AudioFormat = "mp3" | "m4a" | "wav" | "flac" | "opus";
export type MediaFormat = VideoFormat | AudioFormat;

export type VideoQuality =
  | "best"
  | "2160p"
  | "4k"
  | "1440p"
  | "2k"
  | "1080p"
  | "720p"
  | "480p"
  | "360p"
  | "240p"
  | "worst";

export type AudioQuality = "best" | "320k" | "256k" | "192k" | "128k" | "worst";
export type MediaQuality = VideoQuality | AudioQuality;

export class PauseController {
  readonly paused: boolean;
  pause(): boolean;
  resume(): boolean;
  toggle(): boolean;
  onChange(listener: (paused: boolean) => void): () => void;
  waitIfPaused(signal?: AbortSignal): Promise<void>;
}

export interface SetupProgressEvent {
  binary: "yt-dlp" | "ffmpeg" | "ffprobe" | string;
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface DownloadProgressEvent {
  phase: "downloading" | "processing";
  percent: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  title: string | null;
  playlistIndex: number | null;
  playlistCount: number | null;
  status?: string;
  postprocessor?: string | null;
}

export interface DownloadOptions {
  /** Output format (default: `"mp4"`). */
  format?: MediaFormat | string;
  /** Target video resolution or audio bitrate (default: `"best"`). */
  quality?: MediaQuality | string;
  /** Target output directory (default: `process.cwd()`). */
  output?: string;
  /** Explicit yt-dlp output filename template. */
  filenameTemplate?: string;
  /** Override playlist mode (`true` downloads full playlist, `false` downloads single video). */
  playlist?: boolean;
  /** Start index for playlist downloads (1-based). */
  playlistStart?: number;
  /** End index for playlist downloads (1-based). */
  playlistEnd?: number;
  /** Specific playlist item selector (e.g. `"1-5"` or `"1,3,7"`). */
  playlistItems?: string;
  /** Download subtitles (`true` for `"en.*,tr.*"` or custom language selector like `"tr,en"`). */
  subtitles?: boolean | string;
  /** Embed media metadata into output container. */
  embedMetadata?: boolean;
  /** Embed video thumbnail as cover art. */
  embedThumbnail?: boolean;
  /** Extract authentication cookies from an installed browser (`"chrome"`, `"firefox"`, `"safari"`, `"edge"`, `"brave"`). */
  cookiesFromBrowser?: string;
  /** Path to a Netscape-formatted `cookies.txt` file. */
  cookiesFile?: string;
  /** HTTP/HTTPS/SOCKS proxy URL. */
  proxy?: string;
  /** Additional raw arguments forwarded directly to `yt-dlp`. */
  extraArgs?: string[];
  /** Stream raw `yt-dlp` stdout/stderr directly to the parent console. */
  verbose?: boolean;
  /** Alias for `verbose`. */
  rawOutput?: boolean;
  /** Suppress CLI output. */
  quiet?: boolean;
  /** Automatically update managed `yt-dlp` and retry once on outdated extractor errors (default: `true`). */
  autoUpdateOnError?: boolean;
  /** Custom path to `yt-dlp` binary. */
  ytDlpPath?: string;
  /** Custom path to `ffmpeg` binary or directory. */
  ffmpegPath?: string;
  /** Custom cache directory for managed binaries. */
  binDir?: string;
  /** AbortSignal to cancel an active download. */
  signal?: AbortSignal;
  /** Controller to pause and resume an active download. */
  pauseController?: PauseController;
  /** Progress callback invoked during media download and post-processing. */
  onProgress?: (event: DownloadProgressEvent) => void;
  /** Progress callback invoked during first-time binary provisioning. */
  onSetupProgress?: (event: SetupProgressEvent) => void;
}

export interface DownloadedFile {
  filePath: string;
  id: string | null;
  title: string | null;
  duration: number | null;
  ext: string | null;
  /** Video codec reported by yt-dlp, when available. */
  videoCodec?: string;
}

export interface DownloadResult {
  url: string;
  isPlaylist: boolean;
  format: string;
  quality: string;
  outputDir: string;
  filePath: string | null;
  title: string | null;
  files: DownloadedFile[];
}

export interface VideoMetadata {
  type: "video";
  id: string | null;
  title: string | null;
  description: string | null;
  uploader: string | null;
  channelUrl: string | null;
  duration: number | null;
  viewCount: number | null;
  uploadDate: string | null;
  thumbnail: string | null;
  webpageUrl: string;
  availableResolutions: string[];
}

export interface PlaylistEntryMetadata {
  index: number;
  id: string | null;
  title: string | null;
  duration: number | null;
  url: string | null;
  uploader: string | null;
}

export interface PlaylistMetadata {
  type: "playlist";
  id: string | null;
  title: string | null;
  uploader: string | null;
  entryCount: number;
  webpageUrl: string;
  entries: PlaylistEntryMetadata[];
}

export type MediaInfo = VideoMetadata | PlaylistMetadata;

export interface InfoOptions {
  playlist?: boolean;
  cookiesFromBrowser?: string;
  cookiesFile?: string;
  proxy?: string;
  ytDlpPath?: string;
  binDir?: string;
  signal?: AbortSignal;
  onSetupProgress?: (event: SetupProgressEvent) => void;
}

export interface BinaryEnsureOptions {
  ytDlpPath?: string;
  ffmpegPath?: string;
  binDir?: string;
  needFfmpeg?: boolean;
  forceDownload?: boolean;
  signal?: AbortSignal;
  pauseController?: PauseController;
  onSetupProgress?: (event: SetupProgressEvent) => void;
}

export interface BinaryEnsureResult {
  ytDlpPath: string;
  ytDlpSource: "custom" | "managed" | "system";
  ytDlpVersion?: string;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  ffmpegLocation: string | null;
  ffmpegSource: "custom" | "managed" | "system" | null;
  nodePath: string;
  binDir: string;
}

export interface BinaryStatus {
  platform: NodeJS.Platform;
  arch: string;
  musl: boolean;
  nodeVersion: string;
  nodePath: string;
  binDir: string;
  supportedAutoSetup: boolean;
  targetError: string | null;
  ytDlp: {
    installed: boolean;
    path: string | null;
    source: "custom" | "managed" | "system" | "missing";
    version: string | null;
    fresh: boolean;
  };
  ffmpeg: {
    installed: boolean;
    path: string | null;
    ffprobePath: string | null;
    source: "custom" | "managed" | "system" | "missing";
    version: string | null;
  };
}

export interface ParsedMediaUrl {
  url: string;
  isYouTube: boolean;
  videoId: string | null;
  playlistId: string | null;
  hasListParam: boolean;
  isPurePlaylist: boolean;
}

export const SUPPORTED_FORMATS: readonly string[];
export const VIDEO_FORMATS: readonly string[];
export const AUDIO_FORMATS: readonly string[];
export const SUPPORTED_QUALITIES: readonly string[];

export function downloadVideo(url: string, options?: DownloadOptions): Promise<DownloadResult>;
export function downloadPlaylist(url: string, options?: DownloadOptions): Promise<DownloadResult>;
export function download(url: string, options?: DownloadOptions): Promise<DownloadResult>;
export function getVideoInfo(url: string, options?: InfoOptions): Promise<MediaInfo>;
export function ensureBinaries(options?: BinaryEnsureOptions): Promise<BinaryEnsureResult>;
export function ensureYtDlp(
  options?: BinaryEnsureOptions
): Promise<{ path: string; source: "custom" | "managed" | "system"; version?: string }>;
export function ensureFfmpeg(options?: BinaryEnsureOptions): Promise<{
  ffmpegPath: string;
  ffprobePath: string | null;
  ffmpegDir: string;
  source: "custom" | "managed" | "system";
}>;
export function updateBinaries(options?: {
  binDir?: string;
  signal?: AbortSignal;
  pauseController?: PauseController;
  onSetupProgress?: (event: SetupProgressEvent) => void;
}): Promise<{
  ytDlpPath: string;
  ytDlpVersion?: string;
  updated: boolean;
  upToDate: boolean;
  ffmpegPath: string;
  ffmpegSource: "custom" | "managed" | "system";
  binDir: string;
}>;
export function getBinaryStatus(options?: {
  ytDlpPath?: string;
  ffmpegPath?: string;
  binDir?: string;
}): Promise<BinaryStatus>;
export function getBinDir(customDir?: string): string;
export function parseMediaUrl(rawInput: string): ParsedMediaUrl;
