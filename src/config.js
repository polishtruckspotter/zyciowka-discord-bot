const fs = require("node:fs");
const path = require("node:path");

function loadToken() {
  if (process.env.DISCORD_TOKEN) {
    return process.env.DISCORD_TOKEN;
  }

  const configPath = path.join(__dirname, "..", "data", "config.json");
  if (!fs.existsSync(configPath)) {
    return undefined;
  }

  try {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return config.DISCORD_TOKEN || config.discordToken || config.botToken || config.token;
  } catch (error) {
    console.warn("[config] Nie udało się odczytać data/config.json:", error.message);
    return undefined;
  }
}

module.exports = { loadToken };
