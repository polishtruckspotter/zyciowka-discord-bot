async function replaceRole(member, currentRole, nextRole, reason) {
  const alreadyHadNextRole = member.roles.cache.has(nextRole.id);
  await member.roles.add(nextRole, reason);

  try {
    await member.roles.remove(currentRole, reason);
  } catch (error) {
    if (!alreadyHadNextRole) {
      try {
        await member.roles.remove(nextRole, `Cofnięcie nieudanej zmiany rangi: ${reason}`);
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
