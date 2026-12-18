// An in-memory stand-in for the Origin Private File System (navigator.storage.getDirectory()), with just
// the parts engine/store.js uses. Writes are staged and only become visible on close(), like the real one.

const notFound = (name) => Object.assign(new Error(`${name} not found`), { name: "NotFoundError" });

export class FakeFile {
  constructor(name) {
    this.kind = "file";
    this.name = name;
    this.data = new Uint8Array(0);
    this.failAbort = false;
  }

  async getFile() {
    return new File([this.data], this.name);
  }

  async createWritable({ keepExistingData = false } = {}) {
    const file = this;
    let staged = keepExistingData ? [this.data] : [];
    let open = true;
    return {
      async write(chunk) {
        if (!open) throw new TypeError("closed");
        staged.push(new Uint8Array(chunk));
      },
      async close() {
        open = false;
        const size = staged.reduce((sum, part) => sum + part.length, 0);
        const out = new Uint8Array(size);
        let p = 0;
        for (const part of staged) {
          out.set(part, p);
          p += part.length;
        }
        file.data = out;
      },
      async abort() {
        open = false;
        staged = [];
        if (file.failAbort) throw new TypeError("already closed");
      },
    };
  }
}

export class FakeDirectory {
  constructor(name = "") {
    this.kind = "directory";
    this.name = name;
    this.children = new Map();
  }

  async getDirectoryHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "directory") throw new TypeError("not a directory");
      return existing;
    }
    if (!create) throw notFound(name);
    const dir = new FakeDirectory(name);
    this.children.set(name, dir);
    return dir;
  }

  async getFileHandle(name, { create = false } = {}) {
    const existing = this.children.get(name);
    if (existing) {
      if (existing.kind !== "file") throw new TypeError("not a file");
      return existing;
    }
    if (!create) throw notFound(name);
    const file = new FakeFile(name);
    this.children.set(name, file);
    return file;
  }

  async removeEntry(name, { recursive = false } = {}) {
    const entry = this.children.get(name);
    if (!entry) throw notFound(name);
    if (entry.kind === "directory" && entry.children.size && !recursive) {
      throw Object.assign(new Error("not empty"), { name: "InvalidModificationError" });
    }
    this.children.delete(name);
  }

  async *keys() {
    for (const name of this.children.keys()) yield name;
  }

  async *entries() {
    for (const entry of this.children.entries()) yield entry;
  }
}

// Installs a fake navigator.storage; returns { root, estimate, restore }.
export function installFakeStorage({ estimate = { quota: 1000, usage: 250 } } = {}) {
  const root = new FakeDirectory();
  const state = { estimate };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      storage: {
        getDirectory: async () => root,
        estimate: async () => state.estimate,
      },
    },
  });
  return {
    root,
    setEstimate(value) {
      state.estimate = value;
    },
    restore() {
      if (previous) Object.defineProperty(globalThis, "navigator", previous);
      else delete globalThis.navigator;
    },
  };
}
