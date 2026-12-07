const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export function relativeTime(date: string) {
  const seconds = Math.max(0, (Date.now() - new Date(date).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return "Saved session";
  if (seconds < 60) return "Just now";
  if (seconds < 3600)
    return relative.format(-Math.floor(seconds / 60), "minute");
  if (seconds < 86400)
    return relative.format(-Math.floor(seconds / 3600), "hour");
  if (seconds < 604800)
    return relative.format(-Math.floor(seconds / 86400), "day");
  return new Date(date).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}
