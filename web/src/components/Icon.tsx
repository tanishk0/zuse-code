// Keeps small interface icons local and consistent without a remote asset dependency.
const paths: Record<string, string> = {
  image: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM3 17l5-5 4 4 4-5 5 6M14 8h.01",
  plus: "M12 5v14M5 12h14",
  "arrow-right": "M4 12h16m-6-6 6 6-6 6",
  "chevron-down": "m6 9 6 6 6-6",
  folder: "M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v11H3z",
  refresh: "M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 3M18 18a8 8 0 0 1-13-3",
  sparkles: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z",
  arrow: "m5 12 7-7 7 7M12 5v14",
  chevron: "m9 5 7 7-7 7",
  branch:
    "M6 8v8M18 8v2a6 6 0 0 1-6 6H6M9 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0M21 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0M9 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  panel: "M3 4h18v16H3zM14 4v16",
  history: "M3 4v6h6M3 10a9 9 0 1 1 2 8M12 7v5l3 2",
  pull: "M6 8v8M18 16V9a4 4 0 0 0-4-4h-2m3-3-3 3 3 3M9 5a3 3 0 1 1-6 0 3 3 0 0 1 6 0M9 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0M21 19a3 3 0 1 1-6 0 3 3 0 0 1 6 0",
  chat: "M4 4h16v12H9l-5 4z",
  close: "m6 6 12 12M6 18 18 6",
  stop: "M6 6h12v12H6z",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
  github:
    "M9 19c-5 1-5-3-7-3m14 6v-4c0-1-1-2-1-2 4 0 6-2 6-5 0-2-1-3-2-4 0-1 0-3-1-3-2 0-3 1-3 1-2-1-5-1-7 0 0 0-2-1-3-1-1 1-1 3 0 4-1 1-2 2-2 4 0 3 2 5 6 5-1 1-1 2-1 3v4",
  menu: "M4 6h16M4 12h16M4 18h16",
  edit: "m15 4 5 5M4 20l4-1L20 7l-4-4L4 15z",
  trash: "M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7",
};
export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={paths[name] ?? paths.chat} />
    </svg>
  );
}
