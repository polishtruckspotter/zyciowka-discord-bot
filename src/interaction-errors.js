function getNestedErrorDetails(error, depth = 0) {
  if (depth >= 3 || !Array.isArray(error?.errors)) return [];

  return error.errors.slice(0, 5).flatMap((entry) => {
    const [property, nestedError] = Array.isArray(entry) ? entry : [null, entry];
    const label = property === null || property === undefined ? "" : `${String(property)}: `;
    const message = typeof nestedError?.message === "string" ? nestedError.message.trim() : nestedError?.name;
    const details = message && message !== error.message ? [`${label}${message}`] : [];
    return [...details, ...getNestedErrorDetails(nestedError, depth + 1)];
  });
}

function formatInteractionError(error) {
  const parts = [];
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  const rawMessage = typeof error?.rawError?.message === "string" ? error.rawError.message.trim() : "";
  const fallback = typeof error === "string" ? error.trim() : error?.name;
  const nestedDetails = getNestedErrorDetails(error);

  if (message) parts.push(message);
  if (rawMessage && !parts.some((part) => part.includes(rawMessage))) parts.push(rawMessage);
  if (nestedDetails.length) parts.push(`szczegóły: ${nestedDetails.join("; ")}`);
  if (error?.code && !parts.some((part) => part.includes(String(error.code)))) {
    parts.push(`kod ${error.code}`);
  }
  if (error?.status && !parts.some((part) => part.includes(String(error.status)))) {
    parts.push(`HTTP ${error.status}`);
  }
  if (!parts.length && fallback) parts.push(fallback);

  return (parts.join(" — ") || "Nieznany błąd.").slice(0, 1500);
}

async function reportInteractionError(interaction, error, logger = console) {
  logger.error("Błąd obsługi interakcji Discord:", error);
  if (interaction.isAutocomplete()) {
    if (error.code === 10062) {
      logger.warn("Pominięto odpowiedź na wygasłą podpowiedź autouzupełniania.");
    }
    return;
  }

  const content = `Nie udało się wykonać tej czynności: ${formatInteractionError(error)}`;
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

module.exports = { formatInteractionError, reportInteractionError };
