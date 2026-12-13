/**
 * DEFAULT values — the project owner has not set final limits yet.
 * Change here when decided (see chobikit-master-prompt.md section 3.4).
 */
export const IMAGE_LIMITS = {
  /** Maximum size per image, in MB. */
  maxFileSizeMB: 50,
  /** Maximum number of images in one batch. */
  maxBatchSize: 50,
} as const;


export const VIDEO_LIMITS = {
  /** Hard cap per video, in MB (browser memory on mid-range phones). */
  maxFileSizeMB: 200,
  /** Above this size, warn that conversion may be slow. */
  warnFileSizeMB: 100,
  /** Approx. ffmpeg.wasm engine download on first use, in MB. */
  engineSizeMB: 32,
} as const;
