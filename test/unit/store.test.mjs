import test from "node:test";
import assert from "node:assert/strict";
import { installFakeStorage } from "../helpers/fake-opfs.mjs";
import { createFile, freeSpace, jobDir, listJobs, removeAll, removeJob, sourceOf } from "../../engine/store.js";

const bytes = (...values) => new Uint8Array(values);

function setup(t, options) {
  const fake = installFakeStorage(options);
  t.after(() => fake.restore());
  return fake;
}

test("jobDir creates streamlet-jobs/<id> and returns the same folder on later calls", async (t) => {
  const { root } = setup(t);
  const dir = await jobDir("job-1");
  assert.equal(dir.kind, "directory");
  assert.equal(dir.name, "job-1");
  assert.ok(root.children.get("streamlet-jobs").children.get("job-1") === dir);
  assert.equal(await jobDir("job-1"), dir);
});

test("listJobs names every job folder, and is empty when there are none", async (t) => {
  setup(t);
  assert.deepEqual(await listJobs(), []);
  await jobDir("a");
  await jobDir("b");
  assert.deepEqual((await listJobs()).sort(), ["a", "b"]);
});

test("removeJob deletes the folder and everything in it", async (t) => {
  setup(t);
  const dir = await jobDir("gone");
  const file = await createFile(dir, "video.mp4");
  await file.write(bytes(1, 2, 3));
  await file.close();
  await jobDir("kept");
  await removeJob("gone");
  assert.deepEqual(await listJobs(), ["kept"]);
});

test("removeJob of a folder that does not exist is a quiet no-op", async (t) => {
  setup(t);
  await assert.doesNotReject(removeJob("never-made"));
  assert.deepEqual(await listJobs(), []);
});

test("removeAll drops the whole streamlet-jobs folder", async (t) => {
  const { root } = setup(t);
  await jobDir("x");
  await jobDir("y");
  await removeAll();
  assert.equal(root.children.has("streamlet-jobs"), false);
});

test("removeAll with nothing stored does not throw", async (t) => {
  const { root } = setup(t);
  await assert.doesNotReject(removeAll());
  assert.equal(root.children.size, 0);
});

test("createFile writes chunks in order, counts bytes, and the data is readable after close", async (t) => {
  setup(t);
  const dir = await jobDir("w");
  const file = await createFile(dir, "track.mp4");
  assert.equal(file.bytes, 0);
  await file.write(bytes(1, 2, 3));
  await file.write(bytes(4, 5));
  assert.equal(file.bytes, 5);
  await file.close();
  assert.equal(file.handle.name, "track.mp4");
  const source = await sourceOf(file.handle);
  assert.equal(source.size, 5);
  assert.deepEqual(await source.read(0, 5), bytes(1, 2, 3, 4, 5));
});

test("createFile replaces an existing file's contents (keepExistingData: false)", async (t) => {
  setup(t);
  const dir = await jobDir("r");
  const first = await createFile(dir, "f");
  await first.write(bytes(9, 9, 9, 9));
  await first.close();
  const second = await createFile(dir, "f");
  await second.write(bytes(7));
  await second.close();
  assert.deepEqual(await (await sourceOf(second.handle)).read(0, 10), bytes(7));
});

test("abort discards staged data and swallows an abort that fails", async (t) => {
  setup(t);
  const dir = await jobDir("a");
  const file = await createFile(dir, "partial");
  await file.write(bytes(1, 2));
  await file.abort();
  assert.equal((await sourceOf(file.handle)).size, 0);

  const failing = await createFile(dir, "failing");
  failing.handle.failAbort = true;
  await assert.doesNotReject(failing.abort());
});

test("sourceOf reads arbitrary ranges, clamped to the end of the file", async (t) => {
  setup(t);
  const dir = await jobDir("s");
  const file = await createFile(dir, "data");
  await file.write(bytes(10, 11, 12, 13, 14, 15));
  await file.close();
  const source = await sourceOf(file.handle);
  assert.ok(source.file instanceof Blob);
  assert.deepEqual(await source.read(2, 3), bytes(12, 13, 14));
  assert.deepEqual(await source.read(4, 100), bytes(14, 15));
  assert.deepEqual(await source.read(6, 1), bytes());
});

test("freeSpace is quota minus usage", async (t) => {
  const fake = setup(t, { estimate: { quota: 5000, usage: 1200 } });
  assert.equal(await freeSpace(), 3800);
  fake.setEstimate({ quota: 100 }); // usage missing -> 0
  assert.equal(await freeSpace(), 100);
  fake.setEstimate({}); // neither reported -> 0
  assert.equal(await freeSpace(), 0);
});
