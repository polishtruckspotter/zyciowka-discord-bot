function channelNameTokens(value) {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u200b-\u200f\uFE0E\uFE0F\uFEFF]/g, "")
    .toLocaleLowerCase("pl-PL")
    .replace(/ł/g, "l")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function formatAiChannelReferences(content, channels) {
  const allowedChannelIds = new Set(channels.map((channel) => channel.id));
  const channelIdsByName = new Map(channels.map((channel) => [
    channelNameTokens(channel.name).join("-"),
    channel.id,
  ]));
  const withValidatedIds = content.replace(/<#(\d+)>/g, (mention, channelId) =>
    allowedChannelIds.has(channelId) ? mention : "kanał");
  return withValidatedIds.replace(/(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_-]{2,100})/giu, (match, prefix, name) => {
    const channelId = channelIdsByName.get(channelNameTokens(name).join("-"));
    return channelId ? `${prefix}<#${channelId}>` : match;
  });
}

module.exports = { formatAiChannelReferences };
