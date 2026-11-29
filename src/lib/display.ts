/** Stable presentation helpers shared by file lists, viewers, and artifact cards. */

/** Human-readable byte size. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[index]}`;
}

export function formatTime(milliseconds: number): string {
  if (!milliseconds) return "";
  const date = new Date(milliseconds);
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
}

/** Short file-kind label used by the file list and generated artifact cards. */
export function extIcon(extension: string): string {
  const labels: Record<string, string> = {
    pdf: "PDF", docx: "DOC", pptx: "PPT", xlsx: "XLS", md: "MD",
    png: "IMG", jpg: "IMG", jpeg: "IMG", gif: "IMG", webp: "IMG", svg: "IMG",
    heic: "IMG", psd: "PSD", mp4: "VID", mov: "VID", webm: "VID",
    step: "CAD", stp: "CAD", brep: "CAD", brp: "CAD",
    ply: "3D",
    zip: "ZIP", epub: "EPUB", xmind: "XM",
    json: "{} ", yaml: "YML", toml: "TOML", csv: "CSV", html: "WEB",
  };
  return labels[extension.toLowerCase()] || extension.toUpperCase().slice(0, 3) || "FILE";
}
