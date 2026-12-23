require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ShareService } = require("../src/share/share.service");

test("completion consumes the linked reverse share and locks the upload without a cookie", async () => {
  const share = {
    id: "synthetic-share",
    uploadLocked: false,
    files: [{}],
    recipients: [],
    reverseShare: { id: "linked-reverse" },
  };
  const usageUpdates = [];
  const prisma = {
    share: {
      findUnique: async () => share,
      update: async ({ data }) => ({ ...share, ...data }),
    },
    reverseShare: {
      update: async (change) => {
        usageUpdates.push(change);
        return { remainingUses: 0 };
      },
    },
  };
  const config = { get: () => false };
  const antivirus = { checkAndRemove: async () => undefined };
  const service = new ShareService(
    prisma,
    config,
    undefined,
    undefined,
    config,
    undefined,
    undefined,
    antivirus,
  );
  assert.equal((await service.complete(share.id)).uploadLocked, true);
  assert.deepEqual(usageUpdates, [
    {
      where: { id: "linked-reverse" },
      data: { remainingUses: { decrement: 1 } },
    },
  ]);
});
