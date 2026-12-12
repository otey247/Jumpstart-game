/** The extensions of the files that get compressed copies. */
export const COMPRESSED_EXTENSIONS: ReadonlySet<string>;

export interface CompressedFile {
  /** The file's path, relative to the build. */
  file: string;
  bytes: number;
  /** The size of each copy, or null when it was not smaller than the file and was left out. */
  br: number | null;
  gz: number | null;
}

/** Writes a .br and a .gz copy beside every text file of the web build in `dist`, and removes stale copies. */
export function compressWebBuild(dist: string): CompressedFile[];
