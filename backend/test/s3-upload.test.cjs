require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { BadRequestException, Logger } = require("@nestjs/common");
const { S3Client } = require("@aws-sdk/client-s3");
const { S3FileService } = require("../src/file/s3.service");

function fixture(
  t,
  {
    maxSize = 10,
    reverseLimit,
    existingSize = 0,
    abortFailures = 0,
    abortErrorName = "Error",
    uploadFailures = 0,
    onCommand,
  } = {},
) {
  const share = {
    uploadLocked: false,
    files: [{ size: String(existingSize) }],
    reverseShare: reverseLimit ? { maxShareSize: String(reverseLimit) } : null,
  };
  const state = { exists: true };
  const logs = [];
  t.mock.method(Logger.prototype, "error", (...args) => logs.push(args));
  const commands = [];
  const inputs = [];
  const records = [];
  t.mock.method(S3Client.prototype, "send", async (command) => {
    commands.push(command.constructor.name);
    inputs.push(command.input);
    if (onCommand) {
      const response = await onCommand(command);
      if (response !== undefined) return response;
    }
    switch (command.constructor.name) {
      case "CreateMultipartUploadCommand":
        return { UploadId: "synthetic-upload" };
      case "UploadPartCommand":
        if (uploadFailures-- > 0) throw new Error("Synthetic upload failure");
        return { ETag: "synthetic-etag" };
      case "CompleteMultipartUploadCommand":
        return {};
      case "AbortMultipartUploadCommand":
        if (abortFailures-- > 0) {
          const error = new Error("Synthetic abort failure");
          error.name = abortErrorName;
          throw error;
        }
        return {};
      case "HeadObjectCommand":
        return { ContentLength: 3 };
      default:
        throw new Error("Unexpected S3 command");
    }
  });
  const prisma = {
    share: {
      findUnique: async ({ include }) =>
        state.exists
          ? {
              ...share,
              files: include?.files ? share.files : undefined,
              reverseShare: include?.reverseShare
                ? share.reverseShare
                : undefined,
            }
          : null,
    },
    file: {
      create: async ({ data }) => {
        records.push(data);
        return data;
      },
    },
  };
  const values = {
    "share.maxSize": maxSize,
    "s3.region": "us-east-1",
    "s3.endpoint": "http://127.0.0.1:1",
    "s3.key": "synthetic",
    "s3.secret": "synthetic",
    "s3.bucketName": "synthetic",
    "s3.bucketPath": "",
    "s3.useChecksum": false,
  };
  const config = {
    get: (key) => {
      if (!(key in values)) throw new Error(`Unknown config ${key}`);
      return values[key];
    },
  };
  const service = new S3FileService(prisma, config);
  const file = {
    id: "00000000-0000-4000-8000-000000000001",
    name: "synthetic.txt",
  };
  const upload = (body, index = 0, total = 1, shareId = "synthetic-share") =>
    service.create(
      Buffer.from(body).toString("base64"),
      { index, total },
      file,
      shareId,
    );
  return { share, state, logs, commands, inputs, records, upload };
}

test("unlocked S3 upload completes and records its file", async (t) => {
  const { upload, commands, records } = fixture(t);
  assert.equal((await upload("abc")).name, "synthetic.txt");
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "CompleteMultipartUploadCommand",
    "HeadObjectCommand",
  ]);
  assert.equal(records.length, 1);
  assert.equal(records[0].size, "3");
});

test("locking between chunks aborts the open S3 session exactly once", async (t) => {
  const { upload, commands, inputs, share, records } = fixture(t);
  await upload("abc", 0, 2);
  share.uploadLocked = true;
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
  ]);
  assert.equal(records.length, 0);
  assert.deepEqual(inputs.at(-1), {
    Bucket: "synthetic",
    Key: "synthetic-share/synthetic.txt",
    UploadId: "synthetic-upload",
  });
});

for (const options of [
  { maxSize: 2 },
  { reverseLimit: 2 },
  { maxSize: 4, existingSize: 2 },
]) {
  test(`oversized S3 upload is rejected without storage access: ${JSON.stringify(options)}`, async (t) => {
    const { upload, commands, records } = fixture(t, options);
    await assert.rejects(upload("abc"), (error) => error.getStatus?.() === 413);
    assert.deepEqual(commands, []);
    assert.deepEqual(records, []);
  });
}

test("S3 size accounting includes earlier chunks and aborts on overflow", async (t) => {
  const { upload, commands, records } = fixture(t, { maxSize: 5 });
  await upload("abc", 0, 2);
  await assert.rejects(
    upload("def", 1, 2),
    (error) => error.getStatus?.() === 413,
  );
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
  ]);
  assert.deepEqual(records, []);
});

test("S3 allows the exact configured size limit", async (t) => {
  const { upload, records } = fixture(t, { maxSize: 3, reverseLimit: 3 });
  await upload("abc");
  assert.equal(records.length, 1);
});

test("failed S3 cleanup retains the session for a later retry", async (t) => {
  const { upload, commands, share } = fixture(t, { abortFailures: 1 });
  await upload("abc", 0, 2);
  share.uploadLocked = true;
  await assert.rejects(
    upload("def", 1, 2),
    (error) => error.getStatus?.() === 500,
  );
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
    "AbortMultipartUploadCommand",
  ]);
});

test("NoSuchUpload clears an already absent session", async (t) => {
  const { upload, share, commands } = fixture(t, {
    abortFailures: 1,
    abortErrorName: "NoSuchUpload",
  });
  await upload("abc", 0, 2);
  share.uploadLocked = true;
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
  ]);
});

test("chunk zero retry aborts the old session and resets its byte budget", async (t) => {
  const { upload, commands, records } = fixture(t, { maxSize: 4 });
  await upload("abc", 0, 2);
  await upload("xyz");
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "CompleteMultipartUploadCommand",
    "HeadObjectCommand",
  ]);
  assert.equal(records.length, 1);
});

test("failed cleanup blocks restart and logs the abort failure", async (t) => {
  const { upload, commands, logs } = fixture(t, {
    abortFailures: 1,
    abortErrorName: "AccessDenied",
  });
  await upload("abc", 0, 2);
  await assert.rejects(upload("xyz"), (error) => error.getStatus?.() === 500);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
  ]);
  assert.ok(logs.length > 0);
  await upload("xyz");
  assert.equal(
    commands.filter((name) => name === "CreateMultipartUploadCommand").length,
    2,
  );
});

test("upload failure is logged before failed abort and leaves cleanup retryable", async (t) => {
  const { upload, commands, logs, share } = fixture(t, {
    uploadFailures: 1,
    abortFailures: 1,
  });
  await assert.rejects(
    upload("abc", 0, 2),
    (error) => error.getStatus?.() === 500,
  );
  assert.equal(logs[0]?.[0]?.message, "Synthetic upload failure");
  assert.ok(logs.length >= 2);
  share.uploadLocked = true;
  await assert.rejects(upload("abc", 1, 2), BadRequestException);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
    "AbortMultipartUploadCommand",
  ]);
});

test("share mismatch leaves the original session usable without cleanup", async (t) => {
  const { upload, commands } = fixture(t);
  await upload("abc", 0, 2);
  await assert.rejects(
    upload("def", 1, 2, "different-share"),
    BadRequestException,
  );
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
  ]);
  await upload("def", 1, 2);
  assert.equal(commands.includes("AbortMultipartUploadCommand"), false);
});

test("missing share aborts its pending session once", async (t) => {
  const { upload, state, commands } = fixture(t);
  await upload("abc", 0, 2);
  state.exists = false;
  await assert.rejects(
    upload("def", 1, 2),
    (error) => error.getStatus?.() === 404,
  );
  await assert.rejects(
    upload("def", 1, 2),
    (error) => error.getStatus?.() === 404,
  );
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "AbortMultipartUploadCommand",
  ]);
});

test("completed session is removed and never aborted by a later rejection", async (t) => {
  const { upload, share, commands } = fixture(t);
  await upload("abc");
  share.uploadLocked = true;
  await assert.rejects(upload("def", 1, 2), BadRequestException);
  assert.deepEqual(commands, [
    "CreateMultipartUploadCommand",
    "UploadPartCommand",
    "CompleteMultipartUploadCommand",
    "HeadObjectCommand",
  ]);
});

test("late failure of an old chunk cannot abort or remove its replacement session", async (t) => {
  let rejectOld;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });
  const pending = new Promise((resolve, reject) => {
    rejectOld = reject;
  });
  let session = 0;
  const { upload, commands, inputs, records } = fixture(t, {
    onCommand: async (command) => {
      if (command.constructor.name === "CreateMultipartUploadCommand") {
        return { UploadId: `session-${++session}` };
      }
      if (
        command.constructor.name === "UploadPartCommand" &&
        command.input.UploadId === "session-1"
      ) {
        markStarted();
        return pending;
      }
    },
  });
  const failed = assert.rejects(upload("abc", 0, 2), /Multipart upload failed/);
  await started;
  await upload("xyz", 0, 2);
  rejectOld(new Error("Synthetic delayed part failure"));
  await failed;
  assert.deepEqual(
    inputs
      .filter(
        (input, index) => commands[index] === "AbortMultipartUploadCommand",
      )
      .map((input) => input.UploadId),
    ["session-1", "session-1"],
  );
  await upload("def", 1, 2);
  assert.equal(records.length, 1);
  assert.equal(
    inputs.find(
      (input, index) => commands[index] === "CompleteMultipartUploadCommand",
    ).UploadId,
    "session-2",
  );
});

test("late completion of an old session preserves its replacement for later chunks", async (t) => {
  let releaseCompletion;
  let markCompleting;
  const completing = new Promise((resolve) => {
    markCompleting = resolve;
  });
  const pendingCompletion = new Promise((resolve) => {
    releaseCompletion = resolve;
  });
  let session = 0;
  const { upload, commands, inputs, records } = fixture(t, {
    onCommand: async (command) => {
      if (command.constructor.name === "CreateMultipartUploadCommand") {
        return { UploadId: `session-${++session}` };
      }
      if (
        command.constructor.name === "CompleteMultipartUploadCommand" &&
        command.input.UploadId === "session-1"
      ) {
        markCompleting();
        return pendingCompletion;
      }
    },
  });
  const oldUpload = upload("abc");
  await completing;
  await upload("xyz", 0, 3);
  releaseCompletion({});
  await oldUpload;
  assert.equal(records.length, 1);

  // Continue the replacement without completing it or creating duplicate metadata.
  await upload("def", 1, 3);
  assert.equal(commands.at(-1), "UploadPartCommand");
  assert.equal(inputs.at(-1).UploadId, "session-2");
  assert.deepEqual(
    inputs
      .filter(
        (input, index) => commands[index] === "AbortMultipartUploadCommand",
      )
      .map((input) => input.UploadId),
    ["session-1"],
  );
});
