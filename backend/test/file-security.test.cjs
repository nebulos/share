require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ForbiddenException, NotFoundException } = require("@nestjs/common");
const {
  ExecutionContextHost,
} = require("@nestjs/core/helpers/execution-context-host");
const { JwtService } = require("@nestjs/jwt");
const { JwtStrategy } = require("../src/auth/strategy/jwt.strategy");
const { FileSecurityGuard } = require("../src/file/guard/fileSecurity.guard");
const { ShareOwnerGuard } = require("../src/share/guard/shareOwner.guard");
const {
  ShareTokenSecurity,
} = require("../src/share/guard/shareTokenSecurity.guard");
const { ShareService } = require("../src/share/share.service");

// Only the database and configuration boundaries are replaced. Authentication,
// token verification, and the guards run the application's actual code.
function fixture({ userId, token = false, reverseToken, ...overrides } = {}) {
  const share = {
    id: "synthetic-share",
    creatorId: "uploader",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    expiration: new Date(0),
    views: 0,
    uploadLocked: true,
    security: null,
    reverseShare: {
      creatorId: "recipient",
      publicAccess: false,
      token: "synthetic-upload-token",
    },
    ...overrides,
  };
  const updates = [];
  const prisma = {
    share: {
      findUnique: async ({ include }) => ({
        ...share,
        reverseShare: include?.reverseShare ? share.reverseShare : undefined,
      }),
      update: async (change) => {
        updates.push(change);
      },
    },
    user: {
      findUnique: async ({ where }) => ({ id: where.id, isAdmin: false }),
    },
  };
  const config = {
    get: (key) => {
      if (key === "internal.jwtSecret") return "synthetic-test-secret-only";
      if (key === "share.allowUnauthenticatedShares") return true;
      throw new Error(`Unexpected config key: ${key}`);
    },
  };
  const jwt = new JwtService({ secret: config.get("internal.jwtSecret") });
  new JwtStrategy(config, prisma);
  const service = new ShareService(
    prisma,
    config,
    undefined,
    undefined,
    config,
    jwt,
    undefined,
    undefined,
  );
  const request = {
    params: { shareId: share.id },
    cookies: {
      reverse_share_token: reverseToken,
      ...(userId ? { access_token: jwt.sign({ sub: userId }) } : {}),
      ...(token
        ? {
            [`share_${share.id}_token`]: jwt.sign({
              shareId: share.id,
              shareCreatedAt: Math.floor(share.createdAt.getTime() / 1000),
            }),
          }
        : {}),
    },
  };
  return {
    guard: new FileSecurityGuard(service, prisma, config),
    ownerGuard: new ShareOwnerGuard(config, prisma),
    tokenGuard: new ShareTokenSecurity(prisma, service, config),
    context: new ExecutionContextHost([request, {}]),
    updates,
  };
}

test("private reverse share denies anonymous access without consuming a view", async () => {
  const { guard, context, updates } = fixture();
  await assert.rejects(guard.canActivate(context), ForbiddenException);
  assert.equal(updates.length, 0);
});

for (const token of [false, true]) {
  test(`private reverse share denies an unrelated user (share token: ${token})`, async () => {
    const { guard, context, updates } = fixture({ userId: "unrelated", token });
    await assert.rejects(guard.canActivate(context), ForbiddenException);
    assert.equal(updates.length, 0);
  });

  for (const userId of ["uploader", "recipient"]) {
    test(`private reverse share allows ${userId} (share token: ${token})`, async () => {
      const { guard, context } = fixture({ userId, token });
      assert.equal(await guard.canActivate(context), true);
    });
  }
}

test("a share token alone does not grant access to a private reverse share", async () => {
  const { guard, context, updates } = fixture({ token: true });
  await assert.rejects(guard.canActivate(context), ForbiddenException);
  assert.equal(updates.length, 0);
});

test("anonymous upload ownership does not grant anonymous read access", async () => {
  const { guard, context } = fixture({ creatorId: null });
  await assert.rejects(guard.canActivate(context), ForbiddenException);
});

for (const reverseShare of [
  null,
  { creatorId: "recipient", publicAccess: true, token: "public-upload-token" },
]) {
  test(`public access remains available (reverse share: ${reverseShare !== null})`, async () => {
    const { guard, context, updates } = fixture({ reverseShare });
    assert.equal(await guard.canActivate(context), true);
    assert.equal(updates.length, 1);
  });
}

test("an owner still needs a share token when password protection is enabled", async () => {
  const { guard, context, updates } = fixture({
    userId: "recipient",
    security: { password: "synthetic-password-hash" },
  });
  await assert.rejects(guard.canActivate(context), ForbiddenException);
  assert.equal(updates.length, 0);
});

test("an owner cannot read an expired private share", async () => {
  const { guard, context } = fixture({
    userId: "recipient",
    expiration: new Date("2000-01-01T00:00:00Z"),
  });
  await assert.rejects(guard.canActivate(context), NotFoundException);
});

test("an owner cannot exceed the direct-download view limit", async () => {
  const { guard, context, updates } = fixture({
    userId: "recipient",
    views: 1,
    security: { maxViews: 1 },
  });
  await assert.rejects(guard.canActivate(context), ForbiddenException);
  assert.equal(updates.length, 0);
});

test("private anonymous upload denies anonymous owner operations after completion", async () => {
  const { ownerGuard, context } = fixture({ creatorId: null });
  assert.equal(await ownerGuard.canActivate(context), false);
});

for (const [label, options, allowed] of [
  [
    "recipient after completion",
    { creatorId: null, userId: "recipient" },
    true,
  ],
  [
    "unrelated user after completion",
    { creatorId: null, userId: "unrelated" },
    false,
  ],
  [
    "valid upload capability before completion",
    {
      creatorId: null,
      uploadLocked: false,
      reverseToken: "synthetic-upload-token",
    },
    true,
  ],
  [
    "missing upload capability before completion",
    { creatorId: null, uploadLocked: false },
    false,
  ],
  [
    "wrong upload capability before completion",
    { creatorId: null, uploadLocked: false, reverseToken: "other-token" },
    false,
  ],
  [
    "upload capability after completion",
    { creatorId: null, reverseToken: "synthetic-upload-token" },
    false,
  ],
  ["ordinary anonymous share", { creatorId: null, reverseShare: null }, true],
  [
    "public anonymous reverse share",
    {
      creatorId: null,
      reverseShare: {
        creatorId: "recipient",
        publicAccess: true,
        token: "public-upload-token",
      },
    },
    true,
  ],
  ["authenticated uploader", { userId: "uploader" }, true],
]) {
  test(`owner operations: ${label}`, async () => {
    const { ownerGuard, context } = fixture(options);
    assert.equal(await ownerGuard.canActivate(context), allowed);
  });
}

test("private token issuance denies an anonymous caller before consuming a view", async () => {
  const { tokenGuard, context, updates } = fixture();
  await assert.rejects(tokenGuard.canActivate(context), ForbiddenException);
  assert.equal(updates.length, 0);
});

for (const userId of ["uploader", "recipient"]) {
  test(`private token issuance allows ${userId} without an existing share token`, async () => {
    const { tokenGuard, context } = fixture({ userId });
    assert.equal(await tokenGuard.canActivate(context), true);
  });
}

test("private token issuance denies an unrelated authenticated user", async () => {
  const { tokenGuard, context } = fixture({ userId: "unrelated" });
  await assert.rejects(tokenGuard.canActivate(context), ForbiddenException);
});

test("ordinary public token issuance remains anonymous", async () => {
  const { tokenGuard, context } = fixture({ reverseShare: null });
  assert.equal(await tokenGuard.canActivate(context), true);
});
