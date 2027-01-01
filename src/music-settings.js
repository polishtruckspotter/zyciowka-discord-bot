const { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const defaultMusicSettingsPath = path.join(__dirname, "..", "data", "music-volume.json");
const defaultVolume = 0.2;

function readVolumes(filePath) {
  let settings;
  try {
    settings = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    console.error(`[music] Nie udało się wczytać ustawień głośności z ${filePath}: ${error.message}`);
    return new Map();
  }

  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    console.error(`[music] Nieprawidłowy format ustawień głośności w ${filePath}; używam wartości domyślnej.`);
    return new Map();
  }

  const entries = Object.entries(settings);
  const validEntries = entries.filter(([, volume]) =>
    typeof volume === "number" && Number.isFinite(volume) && volume >= 0 && volume <= 2
  );
  if (validEntries.length !== entries.length) {
    console.error(`[music] Pomijam nieprawidłowe wartości głośności w ${filePath}.`);
  }
  return new Map(validEntries);
}

function createMusicSettings(filePath = defaultMusicSettingsPath) {
  const volumes = readVolumes(filePath);

  return {
    getVolume(guildId) {
      return volumes.get(guildId) ?? defaultVolume;
    },
    setVolume(guildId, volume) {
      if (typeof guildId !== "string" || !guildId || !Number.isFinite(volume) || volume < 0 || volume > 2) {
        throw new RangeError("Nieprawidłowe ustawienie głośności muzyki.");
      }

      const nextVolumes = new Map(volumes);
      nextVolumes.set(guildId, volume);
      const temporaryPath = `${filePath}.${process.pid}.tmp`;
      mkdirSync(path.dirname(filePath), { recursive: true });
      try {
        writeFileSync(temporaryPath, `${JSON.stringify(Object.fromEntries(nextVolumes), null, 2)}\n`, "utf8");
        renameSync(temporaryPath, filePath);
      } catch (error) {
        try {
          unlinkSync(temporaryPath);
        } catch (cleanupError) {
          if (cleanupError.code !== "ENOENT") {
            console.error(`[music] Nie udało się usunąć tymczasowego pliku ustawień głośności: ${cleanupError.message}`);
          }
        }
        throw error;
      }
      volumes.set(guildId, volume);
    },
  };
}

module.exports = { createMusicSettings };
