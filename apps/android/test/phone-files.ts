import { type } from "arktype";

// What expo-file-system does on Android with the files of one phone, by path: deleting what isn't
// there throws, and an open file is read on from where the last read ended.

const files = new Map<string, string>();

export const phone = {
  files,
  /** Asked before each change, and throws as a full disk does. */
  refuse: (_change: string, _path: string, _text?: string) => {},
};

class Entry {
  path: string;
  constructor(...parts: (string | Entry)[]) {
    this.path = parts
      .map((part) => (type.keywords.string.root.allows(part) ? part : part.path))
      .join("/");
  }
  get name() {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }
}

class File extends Entry {
  get exists() {
    return files.has(this.path);
  }
  async text() {
    const text = files.get(this.path);

    if (text === undefined) throw new Error("No such file");

    return text;
  }
  create() {
    if (this.exists) throw new Error("It already exists");
    phone.refuse("create", this.path);
    files.set(this.path, "");
  }
  async write(text: string, options?: { readonly append?: boolean }) {
    phone.refuse("write", this.path, text);
    files.set(this.path, (options?.append ? (files.get(this.path) ?? "") : "") + text);
  }
  open() {
    const bytes = new TextEncoder().encode(files.get(this.path));

    return {
      offset: 0,
      size: bytes.length,
      async readBytes(length: number) {
        const read = bytes.slice(this.offset, this.offset + length);
        this.offset += read.length;

        return read;
      },
      close() {},
    };
  }
  delete() {
    phone.refuse("delete", this.path);

    if (!files.delete(this.path)) throw new Error("No such file");
  }
}

class Directory extends Entry {
  get exists() {
    return this.list().length > 0;
  }
  create() {}
  list(): File[] {
    return [...files.keys()].flatMap((path) =>
      path.startsWith(`${this.path}/`) ? [new File(path)] : [],
    );
  }
}

export const module = {
  FileMode: { ReadOnly: "r" },
  File,
  Directory,
  Paths: { document: new Directory("/files"), cache: new Directory("/cache") },
};
