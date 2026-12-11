export declare const PACKAGE_DIR: string;
export declare function packagePath(...parts: string[]): string;
export declare function tempDir(): string;
export declare function removeDir(dir: string): void;
export declare function readText(file: string): string;
export declare function writeText(file: string, text: string): void;
export declare function listDir(dir: string): string[];
export declare function exists(file: string): boolean;
export declare function joinPath(...parts: string[]): string;
export declare function runNode(
  script: string,
  args?: string[],
): { status: number | null; stdout: string; stderr: string };
