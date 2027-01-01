const assert = require("node:assert/strict");
const test = require("node:test");
const { formatAiChannelReferences } = require("../src/channel-references");

test("converts known channel names to Discord mentions and preserves known IDs", () => {
  const channels = [
    { id: "123", name: "ticket-współpraca" },
    { id: "456", name: "ogłoszenia" },
  ];

  assert.equal(
    formatAiChannelReferences("Napisz na #ticket-wspolpraca albo <#456>.", channels),
    "Napisz na <#123> albo <#456>.",
  );
});

test("removes channel mentions outside the visible channel set", () => {
  assert.equal(
    formatAiChannelReferences("Zobacz <#999> i #unknown.", [{ id: "123", name: "ogloszenia" }]),
    "Zobacz kanał i #unknown.",
  );
});
