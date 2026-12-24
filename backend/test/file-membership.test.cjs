require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { NotFoundException } = require("@nestjs/common");
const { S3FileService } = require("../src/file/s3.service");

// A mismatched file must be rejected before any storage configuration or I/O.
// This fixture deliberately provides no storage credentials or network client.
for (const operation of ["get", "remove"]) {
  test(`S3 ${operation} rejects a file outside the authorized share`, async () => {
    const prisma = {
      file: {
        findUnique: async ({ where }) =>
          where.shareId === "authorized-share"
            ? null
            : {
                id: "synthetic-file",
                shareId: "different-share",
                name: "example.txt",
              },
      },
    };
    const config = {
      get() {
        throw new Error("Storage must not be accessed");
      },
    };
    const service = new S3FileService(prisma, config);
    await assert.rejects(
      service[operation]("authorized-share", "synthetic-file"),
      NotFoundException,
    );
  });
}

const fs = require("node:fs");
const fsPromises = require("node:fs/promises");
const { LocalFileService } = require("../src/file/local.service");
for (const operation of ["get", "remove"]) {
  test(`Local ${operation} rejects a file outside the authorized share before filesystem access`, async (t) => {
    t.mock.method(
      operation === "get" ? fs : fsPromises,
      operation === "get" ? "createReadStream" : "unlink",
      () => {
        throw new Error("Filesystem must not be accessed");
      },
    );
    const prisma = {
      file: {
        findUnique: async ({ where }) =>
          where.shareId === "authorized-share"
            ? null
            : {
                id: "synthetic-file",
                shareId: "different-share",
                name: "example.txt",
              },
      },
    };
    const service = new LocalFileService(prisma, {});
    await assert.rejects(
      service[operation]("authorized-share", "synthetic-file"),
      NotFoundException,
    );
  });
}

for (const operation of ["get", "remove"]) {
  test(`Local ${operation} still accepts a file in the authorized share`, async (t) => {
    const { Readable } = require("node:stream");
    const body = Readable.from(["synthetic content"]);
    t.mock.method(
      operation === "get" ? fs : fsPromises,
      operation === "get" ? "createReadStream" : "unlink",
      () => (operation === "get" ? body : Promise.resolve()),
    );
    const file = {
      id: "synthetic-file",
      shareId: "authorized-share",
      name: "example.txt",
      size: "17",
    };
    const deleted = [];
    const prisma = {
      file: {
        findUnique: async ({ where }) =>
          where.id === file.id && where.shareId === file.shareId ? file : null,
        delete: async ({ where }) => {
          deleted.push(where.id);
        },
      },
    };
    const service = new LocalFileService(prisma, {});
    const result = await service[operation](file.shareId, file.id);
    if (operation === "get") {
      assert.equal(result.metaData.name, "example.txt");
      assert.equal(result.file, body);
    } else {
      assert.deepEqual(deleted, ["synthetic-file"]);
    }
  });
}

test("S3 rejects adding chunks to a completed share before storage access", async () => {
  const { BadRequestException } = require("@nestjs/common");
  const prisma = {
    share: { findUnique: async () => ({ uploadLocked: true }) },
  };
  const config = {
    get() {
      throw new Error("Storage must not be accessed");
    },
  };
  const service = new S3FileService(prisma, config);
  await assert.rejects(
    service.create(
      "",
      { index: 0, total: 1 },
      { id: "00000000-0000-4000-8000-000000000001", name: "synthetic.txt" },
      "synthetic-share",
    ),
    BadRequestException,
  );
});
