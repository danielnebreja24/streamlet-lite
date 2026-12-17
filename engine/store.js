// Temporary files in the extension's origin private file system (OPFS). Saved videos are assembled
// here on disk, not in memory, so a 2-hour film does not have to fit in RAM.

const ROOT = "streamlet-jobs";

async function rootDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(ROOT, { create: true });
}

export async function jobDir(jobId) {
  return (await rootDir()).getDirectoryHandle(jobId, { create: true });
}

export async function removeJob(jobId) {
  try {
    await (await rootDir()).removeEntry(jobId, { recursive: true });
  } catch {
    // already gone
  }
}

// Names of the job folders still on disk (for diagnostics and tests).
export async function listJobs() {
  const names = [];
  for await (const name of (await rootDir()).keys()) names.push(name);
  return names;
}

export async function removeAll() {
  const root = await navigator.storage.getDirectory();
  try {
    await root.removeEntry(ROOT, { recursive: true });
  } catch {
    // nothing stored
  }
}

export async function createFile(dir, name) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  let bytes = 0;
  return {
    handle,
    get bytes() {
      return bytes;
    },
    async write(data) {
      await writable.write(data);
      bytes += data.length;
    },
    async close() {
      await writable.close();
    },
    async abort() {
      await writable.abort().catch(() => {});
    },
  };
}

// A read-only view of a stored file, in the shape engine/mp4.js expects.
export async function sourceOf(handle) {
  const file = await handle.getFile();
  return {
    file,
    size: file.size,
    read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()),
  };
}

export async function freeSpace() {
  const { quota = 0, usage = 0 } = await navigator.storage.estimate();
  return quota - usage;
}
