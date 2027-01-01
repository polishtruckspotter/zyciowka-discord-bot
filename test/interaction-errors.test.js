const assert = require("node:assert/strict");
const test = require("node:test");
const { formatInteractionError, reportInteractionError } = require("../src/interaction-errors");

test("formats Discord API errors with their useful reason and code", () => {
  assert.equal(
    formatInteractionError({
      message: "DiscordAPIError[50013]: Missing Permissions",
      rawError: { message: "Missing Permissions" },
      code: 50013,
      status: 403,
    }),
    "DiscordAPIError[50013]: Missing Permissions — HTTP 403",
  );
});

test("formats nested validation errors instead of leaving a generic combined error", () => {
  const error = new Error("Received one or more errors");
  error.errors = [
    ["embeds", new Error("Invalid Form Body")],
    ["files", new Error("Expected a valid file path")],
  ];

  assert.equal(
    formatInteractionError(error),
    "Received one or more errors — szczegóły: embeds: Invalid Form Body; files: Expected a valid file path",
  );
});

test("formats errors without a message safely", () => {
  assert.equal(formatInteractionError({ name: "TypeError", code: "EIO" }), "kod EIO");
  assert.equal(formatInteractionError({}), "Nieznany błąd.");
});

test("expired autocomplete errors never call chat-only reply methods", async () => {
  let replyCalls = 0;
  const loggedWarnings = [];
  const logger = {
    error() {},
    warn(...args) {
      loggedWarnings.push(args);
    },
  };
  const interaction = {
    isAutocomplete: () => true,
    reply() {
      replyCalls += 1;
    },
  };

  await reportInteractionError(interaction, Object.assign(new Error("Unknown interaction"), { code: 10062 }), logger);

  assert.equal(replyCalls, 0);
  assert.equal(loggedWarnings.length, 1);
});

test("chat command errors still receive an ephemeral reply", async () => {
  let replyPayload;
  const interaction = {
    isAutocomplete: () => false,
    deferred: false,
    replied: false,
    async reply(payload) {
      replyPayload = payload;
    },
  };

  await reportInteractionError(interaction, new Error("test error"), { error() {} });

  assert.deepEqual(replyPayload, {
    content: "Nie udało się wykonać tej czynności: test error",
    ephemeral: true,
  });
});

test("chat command errors expose Discord API details to the user", async () => {
  let replyPayload;
  const interaction = {
    isAutocomplete: () => false,
    deferred: false,
    replied: false,
    async reply(payload) {
      replyPayload = payload;
    },
  };

  await reportInteractionError(
    interaction,
    Object.assign(new Error("Missing Permissions"), { code: 50013, status: 403 }),
    { error() {} },
  );

  assert.match(replyPayload.content, /Missing Permissions.*50013.*403/);
});
