/**
 * Video converter command builder (pure — unit-testable in Node).
 * The actual ffmpeg.wasm run lives in components/video-workbench.tsx;
 * this module only decides the argument list.
 */

export type VideoOutputFormat = "mp4" | "webm" | "gif" | "mp3" | "wav";
export type VideoQuality = "high" | "balanced" | "small";
/** Max output height in px; 0 = keep original. */
export type ResolutionCap = 0 | 1080 | 720 | 480;

export interface VideoConvertSettings {
  format: VideoOutputFormat;
  quality: VideoQuality;
  resolutionCap: ResolutionCap;
  /** GIF only. */
  gifFps: number;
  /** GIF only: output width in px. */
  gifWidth: number;
}

export const DEFAULT_VIDEO_SETTINGS: VideoConvertSettings = {
  format: "mp4",
  quality: "balanced",
  resolutionCap: 720,
  gifFps: 12,
  gifWidth: 480,
};

export const VIDEO_INPUT_EXTENSIONS = [
  "mp4",
  "webm",
  "mov",
  "mkv",
  "avi",
  "gif",
  "m4v",
  "3gp",
] as const;

export function inputExtension(fileName: string): string {
  const match = /\.([a-z0-9]+)$/i.exec(fileName.trim());
  return match ? match[1].toLowerCase() : "";
}

export function isSupportedVideo(fileName: string, mimeType: string): boolean {
  if (mimeType.startsWith("video/") || mimeType === "image/gif") return true;
  return (VIDEO_INPUT_EXTENSIONS as readonly string[]).includes(
    inputExtension(fileName),
  );
}

export function outputFileName(inputName: string, format: VideoOutputFormat): string {
  const base = inputName.replace(/\.[^.]+$/, "") || "video";
  return `${base}-chobikit.${format}`;
}

export function outputMimeType(format: VideoOutputFormat): string {
  switch (format) {
    case "mp4":
      return "video/mp4";
    case "webm":
      return "video/webm";
    case "gif":
      return "image/gif";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
  }
}

const H264_CRF: Record<VideoQuality, string> = {
  high: "18",
  balanced: "23",
  small: "28",
};
const VP9_CRF: Record<VideoQuality, string> = {
  high: "30",
  balanced: "36",
  small: "43",
};
const MP3_BITRATE: Record<VideoQuality, string> = {
  high: "192k",
  balanced: "128k",
  small: "96k",
};

function scaleFilter(cap: ResolutionCap): string[] {
  if (cap === 0) return [];
  // Cap height, keep aspect, force even dimensions for H.264/VP9.
  return ["-vf", `scale=-2:'min(ih,${cap})'`];
}

/** Build the ffmpeg argument list (without the leading "ffmpeg"). */
export function buildFfmpegArgs(
  inputName: string,
  outputName: string,
  settings: VideoConvertSettings,
): string[] {
  const { format, quality, resolutionCap } = settings;
  const args = ["-i", inputName];

  switch (format) {
    case "mp4":
      args.push(
        ...scaleFilter(resolutionCap),
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", H264_CRF[quality],
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "128k",
        "-movflags", "+faststart",
      );
      break;
    case "webm":
      args.push(
        ...scaleFilter(resolutionCap),
        "-c:v", "libvpx-vp9",
        "-b:v", "0",
        "-crf", VP9_CRF[quality],
        "-deadline", "realtime",
        "-cpu-used", "8",
        "-row-mt", "1",
        "-c:a", "libopus",
        "-b:a", "96k",
      );
      break;
    case "gif": {
      const fps = Math.min(30, Math.max(5, Math.round(settings.gifFps)));
      const width = Math.min(1080, Math.max(160, Math.round(settings.gifWidth)));
      args.push(
        "-filter_complex",
        `[0:v]fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse`,
        "-loop", "0",
      );
      break;
    }
    case "mp3":
      args.push("-vn", "-c:a", "libmp3lame", "-b:a", MP3_BITRATE[quality]);
      break;
    case "wav":
      args.push("-vn", "-c:a", "pcm_s16le");
      break;
  }

  args.push("-y", outputName);
  return args;
}
