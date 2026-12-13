"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { VIDEO_LIMITS } from "@/config/limits";
import { formatBytes } from "@/lib/format";
import { fireConfetti } from "@/lib/confetti";
import {
  DEFAULT_VIDEO_SETTINGS,
  buildFfmpegArgs,
  inputExtension,
  isSupportedVideo,
  outputFileName,
  outputMimeType,
  type ResolutionCap,
  type VideoConvertSettings,
  type VideoOutputFormat,
  type VideoQuality,
} from "@/lib/video/convert";
import type { FFmpeg } from "@ffmpeg/ffmpeg";

type Phase = "idle" | "loading-engine" | "converting" | "done" | "error";

interface VideoMeta {
  duration: number | null;
  width: number | null;
  height: number | null;
}

const FORMATS: { id: VideoOutputFormat; label: string }[] = [
  { id: "mp4", label: "MP4" },
  { id: "webm", label: "WebM" },
  { id: "gif", label: "GIF" },
  { id: "mp3", label: "MP3" },
  { id: "wav", label: "WAV" },
];

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoWorkbench() {
  const t = useTranslations("video");
  const inputRef = useRef<HTMLInputElement>(null);
  const ffmpegRef = useRef<FFmpeg | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const [file, setFile] = useState<File | null>(null);
  const [meta, setMeta] = useState<VideoMeta | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [settings, setSettings] = useState<VideoConvertSettings>(
    DEFAULT_VIDEO_SETTINGS,
  );
  const [phase, setPhase] = useState<Phase>("idle");
  const [progress, setProgress] = useState(0);
  const [engineLoadedMB, setEngineLoadedMB] = useState(0);
  const [engineStarting, setEngineStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ url: string; name: string; size: number } | null>(null);
  const [dragActive, setDragActive] = useState(false);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      if (result) URL.revokeObjectURL(result.url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickFile = useCallback(
    (picked: File | undefined) => {
      if (!picked) return;
      setError(null);
      setResult(null);
      setPhase("idle");
      setProgress(0);
      if (!isSupportedVideo(picked.name, picked.type)) {
        setError(t("errorUnsupported", { name: picked.name }));
        return;
      }
      if (picked.size > VIDEO_LIMITS.maxFileSizeMB * 1024 * 1024) {
        setError(
          t("errorTooLarge", { name: picked.name, limit: VIDEO_LIMITS.maxFileSizeMB }),
        );
        return;
      }
      setFile(picked);
      setMeta(null);
      setPreviewUrl((old) => {
        if (old) URL.revokeObjectURL(old);
        return URL.createObjectURL(picked);
      });
      // Read duration/resolution from a throwaway video element.
      const url = URL.createObjectURL(picked);
      const video = document.createElement("video");
      video.preload = "metadata";
      video.onloadedmetadata = () => {
        setMeta({
          duration: Number.isFinite(video.duration) ? video.duration : null,
          width: video.videoWidth || null,
          height: video.videoHeight || null,
        });
        URL.revokeObjectURL(url);
      };
      video.onerror = () => {
        setMeta({ duration: null, width: null, height: null });
        URL.revokeObjectURL(url);
      };
      video.src = url;
    },
    [t],
  );

  // Fetch a file as a blob URL with real download progress.
  // @ffmpeg/ffmpeg's worker cannot load relative core/wasm URLs reliably
  // (load() hangs silently), so blob URLs are required — same approach as
  // @ffmpeg/util's toBlobURL, plus progress + abort support.
  async function fetchBlobURL(
    url: string,
    mimeType: string,
    signal: AbortSignal,
    onBytes: (loaded: number, total: number) => void,
  ): Promise<string> {
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) {
      throw new Error(`engine download failed: ${response.status} ${url}`);
    }
    const total = Number(response.headers.get("content-length")) || 0;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        loaded += value.byteLength;
        onBytes(loaded, total);
      }
    }
    const blob = new Blob(chunks as BlobPart[], { type: mimeType });
    return URL.createObjectURL(blob);
  }

  async function ensureEngine(): Promise<FFmpeg> {
    if (ffmpegRef.current) return ffmpegRef.current;
    setPhase("loading-engine");
    setProgress(0);
    setEngineLoadedMB(0);
    setEngineStarting(false);
    const abort = new AbortController();
    loadAbortRef.current = abort;
    const origin = window.location.origin;
    let ffmpeg: FFmpeg | null = null;
    try {
      const { FFmpeg } = await import("@ffmpeg/ffmpeg");
      // Imported for parity with the documented setup; blob URLs are built
      // by fetchBlobURL above so we can show progress and support cancel.
      await import("@ffmpeg/util");
      ffmpeg = new FFmpeg();
      ffmpeg.on("progress", ({ progress: p }) => {
        setProgress(Math.min(1, Math.max(0, p)));
      });
      ffmpeg.on("log", ({ message }) => {
        console.debug("[chobikit-video]", message);
      });
      const coreURL = await fetchBlobURL(
        `${origin}/ffmpeg/ffmpeg-core.js`,
        "text/javascript",
        abort.signal,
        () => undefined,
      );
      const wasmURL = await fetchBlobURL(
        `${origin}/ffmpeg/ffmpeg-core.wasm`,
        "application/wasm",
        abort.signal,
        (loaded, total) => {
          setEngineLoadedMB(loaded / 1024 / 1024);
          const denom = total || VIDEO_LIMITS.engineSizeMB * 1024 * 1024;
          setProgress(Math.min(1, loaded / denom));
        },
      );
      setEngineStarting(true);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          ffmpeg.load({
            // Static (unbundled) worker: webpack's bundled worker cannot
            // dynamic-import the core, which made load() hang forever.
            classWorkerURL: `${origin}/ffmpeg/worker.js`,
            coreURL,
            wasmURL,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("engine load timeout (60s)")),
              60_000,
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      console.info("[chobikit-video] engine loaded");
      ffmpegRef.current = ffmpeg;
      return ffmpeg;
    } catch (err) {
      console.error("[chobikit-video] engine load failed", err);
      ffmpeg?.terminate();
      ffmpegRef.current = null; // allow retry
      throw err;
    } finally {
      loadAbortRef.current = null;
      setEngineStarting(false);
    }
  }

  async function convert() {
    if (!file || phase === "converting" || phase === "loading-engine") return;
    setError(null);
    setResult(null);
    setProgress(0);
    cancelledRef.current = false;
    let engineReady = ffmpegRef.current !== null;
    try {
      const ffmpeg = await ensureEngine();
      engineReady = true;
      setPhase("converting");
      const { fetchFile } = await import("@ffmpeg/util");
      const ext = inputExtension(file.name) || "mp4";
      const inputName = `input.${ext}`;
      const outName = outputFileName(file.name, settings.format);
      await ffmpeg.writeFile(inputName, await fetchFile(file));
      const code = await ffmpeg.exec(
        buildFfmpegArgs(inputName, outName, settings),
      );
      if (code !== 0) throw new Error(`ffmpeg exit ${code}`);
      const data = await ffmpeg.readFile(outName);
      const bytes =
        typeof data === "string" ? new TextEncoder().encode(data) : data;
      const blob = new Blob([bytes.buffer as ArrayBuffer], {
        type: outputMimeType(settings.format),
      });
      await ffmpeg.deleteFile(inputName).catch(() => undefined);
      await ffmpeg.deleteFile(outName).catch(() => undefined);
      setResult({ url: URL.createObjectURL(blob), name: outName, size: blob.size });
      setPhase("done");
      fireConfetti();
    } catch (err) {
      if (cancelledRef.current) {
        setPhase("idle");
        setProgress(0);
        return;
      }
      setPhase("error");
      setError(engineReady ? t("errorGeneric") : t("errorEngineLoad"));
      console.error("[chobikit-video] convert failed", err);
    }
  }

  function cancel() {
    cancelledRef.current = true;
    loadAbortRef.current?.abort();
    // Terminating kills the worker; next convert reloads the engine.
    ffmpegRef.current?.terminate();
    ffmpegRef.current = null;
    setPhase("idle");
    setProgress(0);
  }

  const busy = phase === "loading-engine" || phase === "converting";
  const bigFile =
    file !== null && file.size > VIDEO_LIMITS.warnFileSizeMB * 1024 * 1024;
  const savedPercent =
    file && result
      ? Math.round((1 - result.size / file.size) * 100)
      : null;

  const selectClass =
    "min-h-11 w-full rounded-lg border border-border bg-surface px-2 py-2 text-sm text-text";
  const labelClass = "block pb-1 text-sm font-bold text-text";

  return (
    <div className="flex flex-col gap-4">
      <div
        role="button"
        tabIndex={0}
        aria-label={t("dropTitle")}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            inputRef.current?.click();
          }
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragActive(false);
          pickFile(event.dataTransfer.files[0]);
        }}
        className={`flex min-h-44 cursor-pointer flex-col items-center justify-center gap-3 rounded-3xl border-2 border-dashed p-8 text-center transition-all ${
          dragActive
            ? "scale-[1.02] border-primary bg-primary/10 shadow-lg shadow-primary/20"
            : "border-border bg-surface hover:border-primary/50 hover:bg-surface-2"
        }`}
      >
        <span aria-hidden="true" className="text-5xl">
          🎬
        </span>
        <h2 className="text-lg font-extrabold text-text">
          {dragActive ? t("dropActive") : t("dropTitle")}
        </h2>
        <p className="text-sm text-muted">
          {t("dropHint", { limit: VIDEO_LIMITS.maxFileSizeMB })}
        </p>
        <input
          ref={inputRef}
          type="file"
          accept="video/*,.mkv,.avi,.mov,.gif"
          className="sr-only"
          onChange={(event) => {
            pickFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>

      <p className="text-center text-xs text-muted">
        {t("engineNotice", { size: VIDEO_LIMITS.engineSizeMB })}
      </p>

      {error && (
        <p
          role="alert"
          className="rounded-2xl border border-error/50 bg-error/10 px-4 py-3 text-sm font-semibold text-error"
        >
          {error}
        </p>
      )}

      {file && (
        <section className="ck-pop-in rounded-3xl border border-border bg-surface p-4 sm:p-5">
          <div className="flex flex-col gap-4 sm:flex-row">
            {previewUrl && (
              <video
                src={previewUrl}
                controls
                playsInline
                className="max-h-56 w-full rounded-2xl bg-black sm:w-64"
              />
            )}
            <div className="min-w-0 flex-1">
              <p className="break-all text-sm font-bold text-text">{file.name}</p>
              <p className="pt-1 text-sm text-muted">
                {formatBytes(file.size)}
                {meta?.duration != null && ` · ${formatDuration(meta.duration)}`}
                {meta?.width != null &&
                  meta?.height != null &&
                  ` · ${meta.width}×${meta.height}`}
              </p>
              {bigFile && (
                <p className="pt-2 text-sm font-semibold text-warning">
                  ⚠️ {t("bigFileWarning", { limit: VIDEO_LIMITS.warnFileSizeMB })}
                </p>
              )}
            </div>
          </div>

          <div className="grid gap-3 pt-4 sm:grid-cols-3">
            <div>
              <label className={labelClass} htmlFor="video-format">
                {t("format")}
              </label>
              <select
                id="video-format"
                value={settings.format}
                disabled={busy}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    format: event.target.value as VideoOutputFormat,
                  })
                }
                className={selectClass}
              >
                {FORMATS.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.label}
                    {f.id === "mp3" || f.id === "wav"
                      ? ` — ${t("audioOnly")}`
                      : ""}
                  </option>
                ))}
              </select>
            </div>
            {settings.format !== "gif" && (
              <div>
                <label className={labelClass} htmlFor="video-quality">
                  {t("quality")}
                </label>
                <select
                  id="video-quality"
                  value={settings.quality}
                  disabled={busy}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      quality: event.target.value as VideoQuality,
                    })
                  }
                  className={selectClass}
                >
                  <option value="high">{t("qualityHigh")}</option>
                  <option value="balanced">{t("qualityBalanced")}</option>
                  <option value="small">{t("qualitySmall")}</option>
                </select>
              </div>
            )}
            {(settings.format === "mp4" || settings.format === "webm") && (
              <div>
                <label className={labelClass} htmlFor="video-resolution">
                  {t("resolution")}
                </label>
                <select
                  id="video-resolution"
                  value={settings.resolutionCap}
                  disabled={busy}
                  onChange={(event) =>
                    setSettings({
                      ...settings,
                      resolutionCap: Number(event.target.value) as ResolutionCap,
                    })
                  }
                  className={selectClass}
                >
                  <option value={0}>{t("resolutionOriginal")}</option>
                  <option value={1080}>1080p</option>
                  <option value={720}>720p</option>
                  <option value={480}>480p</option>
                </select>
              </div>
            )}
            {settings.format === "gif" && (
              <>
                <div>
                  <label className={labelClass} htmlFor="video-gif-fps">
                    {t("gifFps")} · {settings.gifFps}
                  </label>
                  <input
                    id="video-gif-fps"
                    type="range"
                    min={5}
                    max={24}
                    value={settings.gifFps}
                    disabled={busy}
                    onChange={(event) =>
                      setSettings({ ...settings, gifFps: Number(event.target.value) })
                    }
                    className="min-h-11 w-full accent-[var(--ck-accent-video)]"
                  />
                </div>
                <div>
                  <label className={labelClass} htmlFor="video-gif-width">
                    {t("gifWidth")}
                  </label>
                  <select
                    id="video-gif-width"
                    value={settings.gifWidth}
                    disabled={busy}
                    onChange={(event) =>
                      setSettings({ ...settings, gifWidth: Number(event.target.value) })
                    }
                    className={selectClass}
                  >
                    <option value={320}>320px</option>
                    <option value={480}>480px</option>
                    <option value={640}>640px</option>
                  </select>
                </div>
              </>
            )}
          </div>

          {busy && (
            <div className="pt-4" aria-live="polite">
              <p className="pb-2 text-sm font-bold text-text">
                {phase === "loading-engine"
                  ? engineStarting
                    ? t("startingEngine")
                    : t("loadingEngineProgress", {
                        percent: Math.round(progress * 100),
                        loaded: engineLoadedMB.toFixed(1),
                        size: VIDEO_LIMITS.engineSizeMB,
                      })
                  : `${t("converting")} ${Math.round(progress * 100)}%`}
              </p>
              <div className="h-3 overflow-hidden rounded-full bg-surface-2">
                <div
                  className="h-full rounded-full bg-[var(--ck-accent-video)] transition-all"
                  style={{
                    width: `${Math.max(2, Math.round(progress * 100))}%`,
                  }}
                />
              </div>
              <p className="pt-2 text-xs text-muted">{t("keepTabOpen")}</p>
            </div>
          )}

          <div className="flex flex-wrap gap-3 pt-5">
            {!busy ? (
              <button
                type="button"
                onClick={convert}
                className="min-h-11 flex-1 rounded-xl bg-[var(--ck-accent-video)] px-5 py-3 text-base font-extrabold text-white transition-transform hover:scale-[1.01] sm:flex-none sm:px-8"
              >
                🎬 {t("convertButton")}
              </button>
            ) : (
              <button
                type="button"
                onClick={cancel}
                className="min-h-11 rounded-xl border border-error/60 px-5 py-3 text-base font-extrabold text-error"
              >
                {t("cancel")}
              </button>
            )}
          </div>

          {phase === "done" && result && (
            <div className="ck-pop-in pt-5" aria-live="polite">
              <p className="pb-3 text-base font-extrabold text-success">
                {t("successLine")}
              </p>
              {settings.format === "mp4" || settings.format === "webm" ? (
                <video
                  src={result.url}
                  controls
                  playsInline
                  className="max-h-72 w-full rounded-2xl bg-black"
                />
              ) : settings.format === "gif" ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={result.url}
                  alt={result.name}
                  className="max-h-72 rounded-2xl"
                />
              ) : (
                <audio src={result.url} controls className="w-full" />
              )}
              <p className="pt-3 text-sm text-muted">
                {t("original")}: {formatBytes(file.size)} · {t("result")}:{" "}
                {formatBytes(result.size)}
                {savedPercent !== null &&
                  savedPercent > 0 &&
                  ` · ${t("saved", { percent: savedPercent })}`}
              </p>
              <a
                href={result.url}
                download={result.name}
                className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-primary px-6 py-3 text-base font-extrabold text-on-primary"
              >
                ⬇️ {t("download")} ({result.name})
              </a>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
