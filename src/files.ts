import { constants } from "node:fs";
import { lstat, open, realpath, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, parse } from "node:path";
import { Refusal } from "./errors.ts";

export const MAX_FILE = 20 * 1024 * 1024;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0; // not available on Windows, where lstat does this job
const NONBLOCK = constants.O_NONBLOCK ?? 0; // so opening a named pipe can't hang the proxy

/** Plain names only: no separators, no drive or stream colons, no leading dot. */
export function plainName(name: string): boolean {
  return (
    /^[\p{L}\p{N}_(][\p{L}\p{M}\p{N} _.,()+@=#-]{0,179}$/u.test(name) &&
    !/[ .]$/.test(name) &&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
  );
}

export function cleanName(name: string): string {
  return name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N}_.()-]+/gu, "_").slice(-100).replace(/[ .]+$/, "") || "file";
}

/** The one folder the proxy reads from and writes to. */
export class FilesFolder {
  readonly path: string;

  private constructor(path: string) {
    this.path = path;
  }

  static async open(path: string): Promise<FilesFolder> {
    const real = await realpath(path).catch(() => null);
    if (!real || !(await stat(real)).isDirectory()) throw new Error(`--files must name an existing folder: ${path}`);
    if (real === parse(real).root || real === (await realpath(homedir()))) {
      throw new Error("--files must be a folder of its own, not your home folder or a whole disk");
    }
    return new FilesFolder(real);
  }

  async #inside(name: string): Promise<string> {
    if (!plainName(name)) throw new Refusal("File must be a plain name in the files folder, not a path");
    if ((await realpath(this.path).catch(() => "")) !== this.path) {
      throw new Refusal("The files folder is unavailable", "the files folder was moved or replaced");
    }
    return join(this.path, name);
  }

  async save(name: string, data: Buffer): Promise<void> {
    const path = await this.#inside(name);
    let file;
    try {
      // O_EXCL never overwrites and never follows a link.
      file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Refusal(`${name} is already in the files folder`);
      throw new Refusal("The file could not be saved");
    }
    try {
      await file.writeFile(data);
    } catch {
      await unlink(path).catch(() => {});
      throw new Refusal("The file could not be saved");
    } finally {
      await file.close();
    }
  }

  async load(name: string): Promise<Buffer> {
    const path = await this.#inside(name);
    const missing = () => new Refusal(`There is no such file in the files folder, ${this.path}`, "no such file");
    const link = () => new Refusal("That file is a link to somewhere else", "file is a link");
    const before = await lstat(path).catch(() => null);
    if (!before) throw missing();
    if (before.isSymbolicLink()) throw link();
    const file = await open(path, constants.O_RDONLY | NOFOLLOW | NONBLOCK).catch(() => null);
    if (!file) throw missing();
    try {
      // Everything below is asked of the open file, so swapping it afterwards changes nothing.
      const now = await file.stat();
      if (!now.isFile()) throw new Refusal("That is not a file");
      if (now.nlink > 1 || now.ino !== before.ino || now.dev !== before.dev) throw link();
      if (now.size > MAX_FILE) throw new Refusal("Files can be up to 20 MB");
      const data = Buffer.alloc(now.size);
      const { bytesRead } = await file.read(data, 0, now.size, 0);
      return data.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }
}
