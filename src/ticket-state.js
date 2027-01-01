function getTicketStaffTopic(topic) {
  const match = topic?.match(/^ticket:(\d+):([a-z-]+)(?::staff)?$/);
  if (!match) throw new Error("Nie można przejąć kanału, który nie jest ticketem.");
  return `ticket:${match[1]}:${match[2]}:staff`;
}

function isTicketHandedOff(topic, handoffInProgress = false) {
  return handoffInProgress || /^ticket:\d+:[a-z-]+:staff$/.test(topic ?? "");
}

module.exports = { getTicketStaffTopic, isTicketHandedOff };
