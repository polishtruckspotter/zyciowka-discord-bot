async function reportInteractionError(interaction, error, logger = console) {
  logger.error("Błąd obsługi interakcji Discord:", error);
  if (interaction.isAutocomplete()) {
    if (error.code === 10062) {
      logger.warn("Pominięto odpowiedź na wygasłą podpowiedź autouzupełniania.");
    }
    return;
  }

  const content = `Nie udało się wykonać tej czynności: ${error.message}`;
  if (interaction.deferred) {
    await interaction.editReply({ content }).catch((replyError) => {
      logger.error("Nie udało się poinformować użytkownika o błędzie:", replyError);
    });
  } else if (interaction.replied) {
    await interaction.followUp({ content, ephemeral: true }).catch((replyError) => {
      logger.error("Nie udało się poinformować użytkownika o błędzie:", replyError);
    });
  } else {
    await interaction.reply({ content, ephemeral: true }).catch((replyError) => {
      logger.error("Nie udało się poinformować użytkownika o błędzie:", replyError);
    });
  }
}

module.exports = { reportInteractionError };
