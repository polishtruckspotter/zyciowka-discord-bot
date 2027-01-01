const assert = require("node:assert/strict");
const test = require("node:test");
const { reportInteractionError } = require("../src/interaction-errors");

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
