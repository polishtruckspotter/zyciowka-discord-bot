const assert = require("node:assert/strict");
const test = require("node:test");
const { getTicketStaffTopic, isTicketHandedOff } = require("../src/ticket-state");

test("claiming a ticket marks it as handed off to staff", () => {
  const claimedTopic = getTicketStaffTopic("ticket:123456:support");

  assert.equal(claimedTopic, "ticket:123456:support:staff");
  assert.equal(isTicketHandedOff(claimedTopic), true);
  assert.equal(isTicketHandedOff("ticket:123456:support"), false);
});

test("ticket claim preserves an existing handoff marker", () => {
  assert.equal(
    getTicketStaffTopic("ticket:123456:collaboration:staff"),
    "ticket:123456:collaboration:staff",
  );
});

test("ticket handoff state can include an in-progress transfer", () => {
  assert.equal(isTicketHandedOff("ticket:123456:support", true), true);
});
