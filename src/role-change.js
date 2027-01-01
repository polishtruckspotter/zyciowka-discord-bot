async function replaceRole(member, currentRole, nextRole, reason) {
  const alreadyHadNextRole = member.roles.cache.has(nextRole.id);
  const memberWithNextRole = await member.roles.add(nextRole, reason);
  if (!memberWithNextRole.roles.cache.has(nextRole.id)) {
    throw new Error(`Discord nie potwierdził nadania nowej rangi ${nextRole.name}.`);
  }

  try {
    return await memberWithNextRole.roles.remove(currentRole, reason);
  } catch (error) {
    if (!alreadyHadNextRole) {
      try {
        await memberWithNextRole.roles.remove(nextRole, `Cofnięcie nieudanej zmiany rangi: ${reason}`);
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Nie udało się usunąć poprzedniej rangi ani cofnąć nadania nowej.",
        );
      }
    }
    throw error;
  }
}

module.exports = { replaceRole };
