// Shared by the worker and image. Leave room for Git metadata and TAR headers.
export const MiB = 1024 ** 2;
export const source = { entries: 50_000, file: 16 * MiB, bytes: 512 * MiB };
export const manifestBytes = 2 * source.file + MiB;
export const reviewBytes = 64 * MiB;
export const workspaceMiB = 1024;
export const archiveBytes = (workspaceMiB + 128) * MiB;
export const bundleBytes = archiveBytes + 128 * MiB;
export const transferTimeout = 300_000;
