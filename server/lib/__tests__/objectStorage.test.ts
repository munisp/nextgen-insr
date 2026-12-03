import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

import {
  objectStoragePut,
  objectStorageGet,
  objectStorageDelete,
  objectStorageStat,
  objectStorageList,
  objectStoragePresignPut,
  objectStoragePresignGet,
  objectStorageUrl,
  setObjectStorageOperator,
  resetObjectStorageOperator,
  getObjectStorageOperator,
} from "../objectStorage";
import { Operator } from "opendal";

describe("objectStorage", () => {
  let tmpDir: string;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opendal-test-"));
    process.env = { ...originalEnv };
    process.env.OPENDAL_SCHEME = "fs";
    process.env.OPENDAL_FS_ROOT = tmpDir;
    resetObjectStorageOperator();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetObjectStorageOperator();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  describe("getObjectStorageOperator", () => {
    it("returns a valid fs operator", () => {
      const op = getObjectStorageOperator();
      expect(op).toBeDefined();
    });

    it("throws in production when OPENDAL_SCHEME=memory", () => {
      process.env.NODE_ENV = "production";
      process.env.OPENDAL_SCHEME = "memory";
      resetObjectStorageOperator();
      expect(() => getObjectStorageOperator()).toThrow(
        "OPENDAL_SCHEME=memory is forbidden in production"
      );
    });

    it("throws in production when OPENDAL_SCHEME=fs without break-glass", () => {
      process.env.NODE_ENV = "production";
      process.env.OPENDAL_SCHEME = "fs";
      process.env.OPENDAL_ALLOW_FS_IN_PROD = "false";
      resetObjectStorageOperator();
      expect(() => getObjectStorageOperator()).toThrow(
        "OPENDAL_SCHEME=fs is forbidden in production"
      );
    });

    it("throws in production when required S3 vars are missing", () => {
      process.env.NODE_ENV = "production";
      process.env.OPENDAL_SCHEME = "s3";
      delete process.env.OPENDAL_S3_BUCKET;
      delete process.env.OPENDAL_S3_REGION;
      delete process.env.OPENDAL_S3_ENDPOINT;
      delete process.env.OPENDAL_S3_ACCESS_KEY_ID;
      delete process.env.OPENDAL_S3_SECRET_ACCESS_KEY;
      resetObjectStorageOperator();
      expect(() => getObjectStorageOperator()).toThrow(
        "Missing required environment variable"
      );
    });
  });

  describe("put / get / delete / stat / list round-trip", () => {
    it("writes, reads, stats, lists, and deletes a text object", async () => {
      const key = "test/hello.txt";
      const content = "Hello, OpenDAL!";

      // put
      const putResult = await objectStoragePut(key, content, "text/plain");
      expect(putResult.key).toBe(key);
      expect(putResult.url).toContain(key);

      // stat
      const statResult = await objectStorageStat(key);
      expect(statResult.key).toBe(key);
      expect(statResult.contentLength).toBe(content.length);
      // fs backend does not persist contentType; s3 backend does
      if (process.env.OPENDAL_SCHEME !== "fs") {
        expect(statResult.contentType).toBe("text/plain");
      }
      expect(statResult.lastModified).toBeInstanceOf(Date);

      // get
      const getResult = await objectStorageGet(key);
      expect(getResult.key).toBe(key);
      expect(getResult.data.toString("utf-8")).toBe(content);
      expect(getResult.contentLength).toBe(content.length);

      // list
      const listResult = await objectStorageList("test/", 10);
      expect(listResult.length).toBeGreaterThanOrEqual(1);
      expect(listResult.some(e => e.key === key)).toBe(true);

      // delete
      await objectStorageDelete(key);
      await expect(objectStorageStat(key)).rejects.toThrow();
    });

    it("writes binary data", async () => {
      const key = "test/binary.bin";
      const data = Buffer.from([0x00, 0x01, 0x02, 0xff]);

      await objectStoragePut(key, data, "application/octet-stream");
      const getResult = await objectStorageGet(key);
      expect(Buffer.compare(getResult.data, data)).toBe(0);

      await objectStorageDelete(key);
    });

    it("is idempotent on delete of missing key", async () => {
      const key = "test/nonexistent.txt";
      await expect(objectStorageDelete(key)).resolves.toBeUndefined();
    });

    it("lists with limit", async () => {
      await objectStoragePut("a/1.txt", "one", "text/plain");
      await objectStoragePut("a/2.txt", "two", "text/plain");
      await objectStoragePut("a/3.txt", "three", "text/plain");

      const listAll = await objectStorageList("a/", 10);
      expect(listAll.length).toBe(3);

      const listLimited = await objectStorageList("a/", 2);
      expect(listLimited.length).toBe(2);

      await objectStorageDelete("a/1.txt");
      await objectStorageDelete("a/2.txt");
      await objectStorageDelete("a/3.txt");
    });
  });

  describe("presign fail-closed", () => {
    it("throws on fs backend because presign is unsupported", async () => {
      const key = "test/presign.txt";
      await expect(
        objectStoragePresignPut(key, "text/plain", 3600)
      ).rejects.toThrow();
    });

    it("throws on fs backend presignGet because presign is unsupported", async () => {
      const key = "test/presign-get.txt";
      await objectStoragePut(key, "content", "text/plain");
      await expect(
        objectStoragePresignGet(key, 1800)
      ).rejects.toThrow();
      await objectStorageDelete(key);
    });
  });

  describe("objectStorageUrl", () => {
    it("returns a canonical URL for a key", () => {
      const url = objectStorageUrl("foo/bar.txt");
      expect(url).toContain("foo/bar.txt");
    });
  });

  describe("setObjectStorageOperator", () => {
    it("allows injecting a custom operator", async () => {
      const customDir = fs.mkdtempSync(path.join(os.tmpdir(), "opendal-custom-"));
      const customOp = new Operator("fs", { root: customDir });
      setObjectStorageOperator(customOp);

      await objectStoragePut("injected.txt", "injected", "text/plain");
      const filePath = path.join(customDir, "injected.txt");
      expect(fs.readFileSync(filePath, "utf-8")).toBe("injected");

      fs.rmSync(customDir, { recursive: true, force: true });
      resetObjectStorageOperator();
    });
  });
});
