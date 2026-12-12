const extensions: Record<string, string> = {
  "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "m4a",
  "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
};

export function revisionFileName(title: string, revision: { revisionNumber: number; revisionId: string }, format: string): string {
  const safe = title.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Cs}\\/:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ").trim().replace(/^\.+|\.+$/gu, "").replace(/\.(mp4|mov|webm|wav|mp3|m4a|jpg|jpeg|png|webp)$/iu, "");
  const name = [...safe].slice(0, 36).join("").trim() || "Frame";
  const suffix = revision.revisionId.replace(/[^a-zA-Z0-9_-]/gu, "").slice(-8);
  const extension = extensions[format] ?? (/^(srt|vtt|(?:project|fcpxml|otio|jianying)\.zip)$/u.test(format) ? format : "bin");
  return `${name}-v${revision.revisionNumber}-${suffix}.${extension}`;
}
