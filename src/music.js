const { spawn, spawnSync } = require("node:child_process");
const { createReadStream, readdirSync } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { pipeline } = require("node:stream");
const {
  calculateContainerCpuPercent,
  exceedsCpuLimit,
  readContainerCpuSnapshot,
} = require("./cpu-usage");
const { createMusicSettings } = require("./music-settings");
const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
  NoSubscriberBehavior,
  demuxProbe,
  StreamType,
} = require("@discordjs/voice");
const {
  EmbedBuilder,
  SlashCommandBuilder,
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
} = require("discord.js");

const queues = new Map();
const musicSettings = createMusicSettings();
const defaultVoiceChannelId = "1561435547753521315";
const localMusicDirectory = path.join(__dirname, "..", "music_downloads");
const cpuGuardStatePath = path.join(__dirname, "..", "data", "music-cpu-guard.json");
const cpuGuardLimitPercent = 35;
const cpuGuardIntervalMs = 10_000;
const audioExtensions = new Set([".aac", ".aiff", ".flac", ".m4a", ".mp3", ".ogg", ".opus", ".wav", ".webm", ".wma"]);
let youtubeApiPromise;
const autocompleteCache = new Map();
const autocompleteRequests = new Map();
const autocompleteCacheTtlMs = 30_000;
const autocompleteCacheLimit = 100;
const autocompleteResponseDeadlineMs = 1_500;
const voiceCommands = new Set([
  "play", "join", "skip", "stop", "queue", "pause", "resume", "leave",
  "diag", "eq", "volume", "bass", "tone", "musicguard",
]);
const equalizerPresets = {
  off: { name: "Bez efektu", filter: "" },
  bassboost: { name: "Bass boost", filter: "bass=g=8" },
  "bass-mocny": { name: "Mocny bass boost", filter: "bass=g=15" },
  treble: { name: "Wysokie tony", filter: "treble=g=6" },
  pop: { name: "Pop", filter: "bass=g=3,equalizer=f=1500:t=q:w=1:g=3,treble=g=3" },
  rock: { name: "Rock", filter: "bass=g=5,equalizer=f=800:t=q:w=1:g=-3,treble=g=5" },
  vocal: { name: "Wyraźny wokal", filter: "equalizer=f=2500:t=q:w=1:g=6,bass=g=-3" },
  nightcore: { name: "Nightcore", filter: "aresample=48000,asetrate=60000,aresample=48000" },
  slowed: { name: "Slowed + reverb", filter: "aresample=48000,asetrate=40800,aresample=48000,aecho=0.8:0.8:60:0.3" },
  "8d": { name: "8D", filter: "apulsator=hz=0.1" },
  echo: { name: "Echo", filter: "aecho=0.8:0.7:300:0.35" },
  radio: { name: "Stare radio", filter: "highpass=f=300,lowpass=f=3000" },
  karaoke: { name: "Karaoke", filter: "pan=stereo|c0=c0-c1|c1=c1-c0" },
};

function getQueue(guildId) {
  if (!queues.has(guildId)) {
    queues.set(guildId, {
      tracks: [],
      player: null,
      connection: null,
      playing: false,
      volume: musicSettings.getVolume(guildId),
      bass: 0,
      effect: "off",
      resource: null,
      ffmpegProcess: null,
      restarting: false,
      advanceTimer: null,
      guild: null,
      requestedByUserId: null,
      requestedChannelId: null,
      expectedChannelId: null,
      cpuGuardTripped: false,
      cpuGuardReason: null,
      cpuUsagePercent: null,
      cpuUsageSnapshot: null,
      cpuGuardTimer: null,
      cpuGuardLastWarningAt: 0,
      cpuGuardInitialization: null,
      cpuGuardStarted: false,
    });
  }
  return queues.get(guildId);
}

function removeQueue(guildId) {
  const queue = queues.get(guildId);
  if (queue?.cpuGuardTimer) clearTimeout(queue.cpuGuardTimer);
  queues.delete(guildId);
}

function mergeCommands(commands) {
  const musicCommands = [
    new SlashCommandBuilder()
      .setName("play")
      .setDescription("Wyszukuje utwor po wykonawcy i tytule albo odtwarza link")
      .addStringOption((option) =>
        option
          .setName("utwor")
          .setDescription("Wpisz tytuł utworu albo wklej URL")
          .setRequired(true)
          .setAutocomplete(true),
      )
      .addStringOption((option) =>
        option
          .setName("wykonawca")
          .setDescription("Opcjonalny wykonawca, np. Daft Punk")
          .setAutocomplete(true),
      ),
    new SlashCommandBuilder().setName("join").setDescription("Dolacza do Twojego kanalu glosowego"),
    new SlashCommandBuilder().setName("skip").setDescription("Pomija aktualny utwor"),
    new SlashCommandBuilder().setName("stop").setDescription("Zatrzymuje muzyke i usuwa kolejke"),
    new SlashCommandBuilder().setName("queue").setDescription("Pokazuje kolejke utworow"),
    new SlashCommandBuilder().setName("pause").setDescription("Pauzuje odtwarzanie"),
    new SlashCommandBuilder().setName("resume").setDescription("Wznawia odtwarzanie"),
    new SlashCommandBuilder().setName("leave").setDescription("Wychodzi z kanalu glosowego"),
    new SlashCommandBuilder().setName("diag").setDescription("Sprawdza połączenie głosowe i konfigurację audio"),
    new SlashCommandBuilder()
      .setName("eq")
      .setDescription("Ustawia filtr dźwięku dla odtwarzanej muzyki")
      .addStringOption((option) =>
        option
          .setName("preset")
          .setDescription("Wybierz korektor lub efekt")
          .addChoices(...Object.entries(equalizerPresets).map(([value, preset]) => ({ name: preset.name, value })))
          .setRequired(true),
      ),
    new SlashCommandBuilder()
      .setName("volume")
      .setDescription("Ustawia głośność odtwarzania")
      .addIntegerOption((option) =>
        option.setName("poziom").setDescription("Głośność w procentach (0–200)").setMinValue(0).setMaxValue(200),
      ),
    new SlashCommandBuilder()
      .setName("bass")
      .setDescription("Ustawia dodatkowe wzmocnienie basu")
      .addIntegerOption((option) =>
        option.setName("poziom").setDescription("Wzmocnienie basu od 0 do 20").setMinValue(0).setMaxValue(20),
      ),
    new SlashCommandBuilder().setName("tone").setDescription("Odtwarza ton testowy, aby sprawdzić dźwięk"),
    new SlashCommandBuilder()
      .setName("musicguard")
      .setDescription("Zeruje blokadę muzyki nałożoną przez limit CPU")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addSubcommand((subcommand) => subcommand.setName("reset").setDescription("Ponownie włącza muzykę po sprawdzeniu limitu CPU")),
  ].map((command) => command.toJSON());

  return [...commands, ...musicCommands];
}

function handles(commandName) {
  return voiceCommands.has(commandName);
}

function buildTrackSearchQuery(title, artist = "") {
  return [title, artist].map((part) => part.trim()).filter(Boolean).join(" ");
}

function getLocalMusicTracks(directory = localMusicDirectory) {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && audioExtensions.has(path.extname(entry.name).toLowerCase()))
    .sort((left, right) => left.name.localeCompare(right.name));
  const preEncodedStems = new Set(
    files
      .filter((entry) => path.extname(entry.name).toLowerCase() === ".opus")
      .map((entry) => path.parse(entry.name).name.toLocaleLowerCase()),
  );

  return files
    .filter((entry) => path.extname(entry.name).toLowerCase() === ".opus"
      || !preEncodedStems.has(path.parse(entry.name).name.toLocaleLowerCase()))
    .map((entry) => ({
      title: path.parse(entry.name).name,
      filePath: path.join(directory, entry.name),
      duration: "plik lokalny",
      loop: true,
    }));
}

function getYoutubeVideoId(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    let id;
    if (host === "youtu.be") {
      id = url.pathname.split("/").filter(Boolean)[0];
    } else if (["youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com"].includes(host)) {
      id = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?]+)/)?.[1];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function getTrackUrl(videoUrl, fallbackUrl) {
  const id = getYoutubeVideoId(videoUrl || fallbackUrl || "");
  if (!id) {
    throw new Error("Nie udało się uzyskać prawidłowego adresu URL utworu z YouTube.");
  }
  return `https://www.youtube.com/watch?v=${id}`;
}

function getYoutubeApi() {
  if (!youtubeApiPromise) {
    youtubeApiPromise = import("@distube/ytdl-core").then((api) => ({
      client: new api.Ytdl(),
      Quality: api.Quality,
      SearchType: api.SearchType,
    }));
  }
  return youtubeApiPromise;
}

function isSupportedNodeVersion(version) {
  const [major, minor, patch] = version.split(".").map(Number);
  return major >= 26
    || (major === 24 && minor >= 15)
    || (major === 22 && (minor > 22 || (minor === 22 && patch >= 2)));
}

function createTrackChoices(results) {
  const seenUrls = new Set();
  const choices = [];
  for (const video of results) {
    if ((video.type && video.type !== "video") || !video.url) continue;
    const value = getTrackUrl(video.url);
    if (seenUrls.has(value)) continue;
    seenUrls.add(value);
    const title = video.title || "Nieznany utwór";
    const channelName = video.author?.name || video.channel?.name;
    const name = channelName ? `${title} — ${channelName}` : title;
    choices.push({
      name: name.length > 100 ? `${name.slice(0, 97)}...` : name,
      value,
    });
    if (choices.length === 10) break;
  }
  return choices;
}

function getAutocompleteChoices(query) {
  const cached = autocompleteCache.get(query);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.choices);
  if (cached) autocompleteCache.delete(query);
  if (autocompleteRequests.has(query)) return autocompleteRequests.get(query);

  const request = (async () => {
    try {
      const { client, SearchType } = await getYoutubeApi();
      const results = await client.search(query, { limit: 10, type: SearchType.Video });
      const choices = createTrackChoices(results);
      if (autocompleteCache.size >= autocompleteCacheLimit) {
        const oldestQuery = autocompleteCache.keys().next().value;
        if (oldestQuery !== undefined) autocompleteCache.delete(oldestQuery);
      }
      autocompleteCache.set(query, { choices, expiresAt: Date.now() + autocompleteCacheTtlMs });
      return choices;
    } catch (error) {
      console.warn(`[music] Nie udało się wyszukać podpowiedzi dla /play: ${error.message}`);
      return [];
    } finally {
      autocompleteRequests.delete(query);
    }
  })();
  autocompleteRequests.set(query, request);
  return request;
}

async function respondToAutocomplete(interaction, choicesPromise, deadlineMs = autocompleteResponseDeadlineMs) {
  let timeout;
  try {
    const choices = await Promise.race([
      choicesPromise,
      new Promise((resolve) => {
        timeout = setTimeout(() => resolve([]), deadlineMs);
      }),
    ]);
    await interaction.respond(choices);
  } catch (error) {
    if (error.code === 10062) {
      console.warn("[music] Discord wygasił interakcję autouzupełniania przed odpowiedzią.");
      return;
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function createAudioFilters(queue) {
  const filters = [];
  const effectFilter = equalizerPresets[queue.effect]?.filter;
  if (effectFilter) filters.push(effectFilter);
  if (queue.bass > 0) filters.push(`bass=g=${queue.bass}`);
  return filters;
}

function stopFfmpeg(ffmpeg) {
  if (!ffmpeg || ffmpeg.killed) return;
  ffmpeg.intentionalStop = true;
  ffmpeg.kill();
}

function pipeAudioInput(inputStream, ffmpegStdin, onError) {
  pipeline(inputStream, ffmpegStdin, (error) => {
    if (error) onError(error);
  });
}

function canPlayOpusWithoutTranscoding(probeType, queue, filters, seekSeconds) {
  return (probeType === StreamType.OggOpus || probeType === StreamType.WebmOpus)
    && filters.length === 0
    && queue.volume === 1
    && seekSeconds === 0;
}

function advanceQueueTrack(tracks, track, completed = false) {
  if (tracks[0] !== track) return false;
  tracks.shift();
  if (completed && track.loop) tracks.push(track);
  return true;
}

function clearAdvanceTimer(queue) {
  if (!queue.advanceTimer) return;
  clearTimeout(queue.advanceTimer);
  queue.advanceTimer = null;
}

async function readCpuGuardState() {
  try {
    const state = JSON.parse(await fs.readFile(cpuGuardStatePath, "utf8"));
    if (state?.disabled !== true) throw new Error("Nieprawidłowy stan ochrony CPU.");
    return state;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function writeCpuGuardState(state) {
  await fs.mkdir(path.dirname(cpuGuardStatePath), { recursive: true });
  const temporaryPath = `${cpuGuardStatePath}.${process.pid}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(temporaryPath, cpuGuardStatePath);
}

async function stopForCpuGuard(guild, queue, reason, percent = null) {
  if (!queue.cpuGuardTripped) {
    queue.cpuGuardTripped = true;
    queue.cpuGuardReason = reason;
    queue.cpuGuardLastWarningAt = Date.now();
    try {
      await writeCpuGuardState({
        disabled: true,
        guildId: guild.id,
        reason,
        usagePercent: percent,
        triggeredAt: new Date().toISOString(),
      });
    } catch (error) {
      console.error("[cpu-guard] Nie udało się zapisać trwałej blokady muzyki:", error);
    }
    console.warn(
      `[cpu-guard] Wyłączam muzykę na tym serwerze: ${reason}${percent === null ? "" : ` (${percent.toFixed(1)}% CPU)`}. Użyj /musicguard reset dopiero po zmniejszeniu obciążenia.`,
    );
  }

  clearAdvanceTimer(queue);
  queue.tracks = [];
  stopFfmpeg(queue.ffmpegProcess);
  queue.ffmpegProcess = null;
  queue.restarting = true;
  queue.player?.stop(true);
  queue.restarting = false;
  queue.nowPlaying = null;
  queue.resource = null;
  queue.playing = false;
}

async function initializeCpuGuard(guild, queue) {
  if (!queue.cpuGuardInitialization) {
    queue.cpuGuardInitialization = (async () => {
      try {
        const savedGuardState = await readCpuGuardState();
        if (savedGuardState) {
          queue.cpuGuardTripped = true;
          queue.cpuGuardReason = savedGuardState.reason ?? "wcześniejsze przekroczenie limitu CPU";
        }
      } catch (error) {
        console.error("[cpu-guard] Nie udało się odczytać trwałej blokady CPU; muzyka zostanie bezpiecznie wyłączona:", error);
        await stopForCpuGuard(guild, queue, `nie można odczytać stanu ochrony CPU: ${error.message}`);
      }
      if (!queue.cpuGuardStarted) await startCpuGuard(guild, queue);
    })();
  }
  await queue.cpuGuardInitialization;
}

function scheduleCpuGuardSample(guild, queue) {
  if (queue.cpuGuardTimer || queues.get(guild.id) !== queue) return;
  queue.cpuGuardTimer = setTimeout(() => {
    queue.cpuGuardTimer = null;
    sampleCpuUsage(guild, queue).catch((error) => {
      console.error("[cpu-guard] Błąd pomiaru CPU:", error);
    });
  }, cpuGuardIntervalMs);
  queue.cpuGuardTimer.unref?.();
}

async function sampleCpuUsage(guild, queue) {
  if (queues.get(guild.id) !== queue) return;
  try {
    const current = await readContainerCpuSnapshot();
    if (queue.cpuUsageSnapshot) {
      const percent = calculateContainerCpuPercent(queue.cpuUsageSnapshot, current);
      queue.cpuUsagePercent = percent;
      if (exceedsCpuLimit(percent, cpuGuardLimitPercent)) {
        if (!queue.cpuGuardTripped) {
          await stopForCpuGuard(guild, queue, `zużycie CPU osiągnęło limit ${cpuGuardLimitPercent}%`, percent);
        } else if (Date.now() - queue.cpuGuardLastWarningAt >= 60_000) {
          queue.cpuGuardLastWarningAt = Date.now();
          console.warn(`[cpu-guard] CPU nadal wynosi ${percent.toFixed(1)}% po wyłączeniu muzyki; obciążenie pochodzi z innych zadań lub procesów.`);
        }
      }
    }
    queue.cpuUsageSnapshot = current;
  } catch (error) {
    if (!queue.cpuGuardTripped) {
      await stopForCpuGuard(guild, queue, `nie można odczytać limitu CPU kontenera: ${error.message}`);
    } else if (Date.now() - queue.cpuGuardLastWarningAt >= 60_000) {
      queue.cpuGuardLastWarningAt = Date.now();
      console.error("[cpu-guard] Nie można odczytać bieżącego zużycia CPU:", error);
    }
  } finally {
    scheduleCpuGuardSample(guild, queue);
  }
}

async function startCpuGuard(guild, queue) {
  if (queue.cpuGuardStarted) return;
  queue.cpuGuardStarted = true;
  if (queue.cpuGuardTimer) clearTimeout(queue.cpuGuardTimer);
  queue.cpuGuardTimer = null;
  try {
    queue.cpuUsageSnapshot = await readContainerCpuSnapshot();
  } catch (error) {
    if (process.platform !== "linux") {
      console.warn(`[cpu-guard] Brak pomiaru cgroup na ${process.platform}; ochrona CPU jest niedostępna.`);
      return false;
    }
    await stopForCpuGuard(guild, queue, `nie można odczytać limitu CPU kontenera: ${error.message}`);
  }
  scheduleCpuGuardSample(guild, queue);
  return true;
}

function scheduleNextTrack(guild, queue, delayMs = 0) {
  if (queue.advanceTimer || !queue.tracks.length) return;
  queue.advanceTimer = setTimeout(() => {
    queue.advanceTimer = null;
    playCurrent(guild).catch((error) => {
      console.error("[music] Nie udało się odtworzyć kolejnego utworu:", error.message);
    });
  }, delayMs);
}

function handlePlaybackFailure(guild, queue, error, failedTrack = queue.nowPlaying) {
  queue.lastError = error.message;
  console.error("[music] Błąd odtwarzania:", error.message);
  if (failedTrack) advanceQueueTrack(queue.tracks, failedTrack);
  queue.nowPlaying = null;
  queue.resource = null;
  queue.playing = false;
  stopFfmpeg(queue.ffmpegProcess);
  queue.restarting = true;
  queue.player?.stop(true);
  queue.restarting = false;
  scheduleNextTrack(guild, queue, 1_000);
}

async function handleAutocomplete(interaction) {
  if (interaction.commandName !== "play") return;
  const focusedOption = interaction.options.getFocused(true);
  if (!["utwor", "wykonawca"].includes(focusedOption.name)) return;
  const song = interaction.options.getString("utwor") ?? (focusedOption.name === "utwor" ? focusedOption.value : "");
  const artist = interaction.options.getString("wykonawca") ?? (focusedOption.name === "wykonawca" ? focusedOption.value : "");
  const query = buildTrackSearchQuery(song, artist);
  if (query.length < 2 || getYoutubeVideoId(song)) {
    await interaction.respond([]);
    return;
  }
  await respondToAutocomplete(interaction, getAutocompleteChoices(query));
}

async function resolveTrack(query) {
  const { client, SearchType } = await getYoutubeApi();
  let url = getYoutubeVideoId(query) ? getTrackUrl(query) : null;
  let fallbackTitle = query;

  if (!url) {
    const results = await client.search(query, { limit: 1, type: SearchType.Video });
    const result = results.find((entry) => entry.url);
    if (!result) {
      throw new Error("Nie znaleziono utworu.");
    }
    url = getTrackUrl(result.url);
    fallbackTitle = result.title || query;
  }

  const video = await client.getInfo(url);
  const durationSeconds = video.videoDetails.lengthSeconds;
  const duration = Number.isFinite(durationSeconds)
    ? `${Math.floor(durationSeconds / 60)}:${String(durationSeconds % 60).padStart(2, "0")}`
    : "?";
  return {
    title: video.videoDetails.title || fallbackTitle || "Nieznany utwor",
    url: getTrackUrl(video.videoDetails.url, url),
    duration,
  };
}

function ensurePlayer(guild, queue) {
  if (!queue.player) {
    queue.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });
    queue.connection.subscribe(queue.player);

    queue.player.on(AudioPlayerStatus.Idle, () => {
      if (queue.restarting) return;
      if (queue.nowPlaying) advanceQueueTrack(queue.tracks, queue.nowPlaying, true);
      queue.nowPlaying = null;
      queue.resource = null;
      queue.playing = false;
      scheduleNextTrack(guild, queue);
    });

    queue.player.on("error", (error) => {
      handlePlaybackFailure(guild, queue, error);
    });
  }
}

async function createFfmpegResource(queue, args, inputStream = null, track = null) {
  const ffmpeg = spawn("ffmpeg", args, {
    stdio: [inputStream ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let earlyInputError = null;
  const captureEarlyInputError = (error) => {
    earlyInputError ??= error;
  };
  inputStream?.on("error", captureEarlyInputError);
  let stderr = "";
  ffmpeg.stderr.setEncoding("utf8");
  ffmpeg.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-2000);
  });
  ffmpeg.once("close", (code) => {
    if (code !== 0 && !ffmpeg.intentionalStop) {
      queue.lastError = `FFmpeg exited with code ${code}: ${stderr.trim() || "no details"}`;
      if (queue.ffmpegProcess === ffmpeg) {
        queue.ffmpegProcess = null;
        handlePlaybackFailure(queue.guild, queue, new Error(queue.lastError), track);
      }
    } else if (queue.ffmpegProcess === ffmpeg) {
      queue.ffmpegProcess = null;
    }
  });
  try {
    await new Promise((resolve, reject) => {
      ffmpeg.once("spawn", resolve);
      ffmpeg.once("error", reject);
    });
  } catch (error) {
    queue.lastError = error.message;
    inputStream?.off("error", captureEarlyInputError);
    inputStream?.destroy();
    stopFfmpeg(ffmpeg);
    throw new Error(`Nie można uruchomić FFmpeg: ${error.message}`);
  }
  inputStream?.off("error", captureEarlyInputError);
  if (earlyInputError) {
    stopFfmpeg(ffmpeg);
    inputStream.destroy();
    throw new Error(`Audio source stream failed before FFmpeg started: ${earlyInputError.message}`);
  }
  queue.ffmpegProcess = ffmpeg;
  if (inputStream) {
    pipeAudioInput(inputStream, ffmpeg.stdin, (error) => {
      if (ffmpeg.intentionalStop) return;
      queue.lastError = `Audio source stream failed: ${error.message}`;
      console.error(`[music] ${queue.lastError}`);
      if (queue.ffmpegProcess === ffmpeg) {
        handlePlaybackFailure(queue.guild, queue, new Error(queue.lastError), track);
      }
    });
  }
  try {
    const resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw, inlineVolume: true });
    resource.volume.setVolume(queue.volume);
    return resource;
  } catch (error) {
    stopFfmpeg(ffmpeg);
    inputStream?.destroy();
    if (queue.ffmpegProcess === ffmpeg) queue.ffmpegProcess = null;
    throw error;
  }
}

async function createTrackResource(queue, track, seekSeconds = 0) {
  const filters = createAudioFilters(queue);
  if (track.filePath) {
    if (
      filters.length === 0 &&
      queue.volume === 1 &&
      seekSeconds === 0 &&
      [".ogg", ".opus", ".webm"].includes(path.extname(track.filePath).toLowerCase())
    ) {
      const probe = await demuxProbe(createReadStream(track.filePath));
      if (canPlayOpusWithoutTranscoding(probe.type, queue, filters, seekSeconds)) {
        console.info(`[music] Odtwarzam ${track.title} bez ponownego kodowania Opus.`);
        return createAudioResource(probe.stream, { inputType: probe.type });
      }
      probe.stream.destroy();
    }
    const args = ["-hide_banner", "-loglevel", "error"];
    if (seekSeconds > 0) args.push("-ss", String(seekSeconds));
    args.push("-re", "-i", track.filePath, "-vn");
    if (filters.length) args.push("-af", filters.join(","));
    args.push("-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "pipe:1");
    return createFfmpegResource(queue, args, null, track);
  }

  const { client, Quality } = await getYoutubeApi();
  const video = await client.getInfo(track.url);
  const stream = client.download(video, {
    quality: Quality.HighestAudio,
    filter: { hasAudio: true, hasVideo: false },
    ...(seekSeconds > 0 ? { startTimeMs: Math.floor(seekSeconds * 1000) } : {}),
  });
  const needsProcessing = filters.length > 0 || queue.volume !== 1;

  if (!needsProcessing) {
    const probe = await demuxProbe(stream);
    return createAudioResource(probe.stream, { inputType: probe.type });
  }

  const args = ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn"];
  if (filters.length) args.push("-af", filters.join(","));
  args.push("-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "pipe:1");
  return createFfmpegResource(queue, args, stream, track);
}

async function playCurrent(guild, seekSeconds = 0) {
  const queue = getQueue(guild.id);
  clearAdvanceTimer(queue);
  if (!queue.connection || queue.playing || !queue.tracks.length) return;

  const track = queue.tracks[0];
  queue.guild = guild;
  queue.playing = true;
  try {
    const resource = await createTrackResource(queue, track, seekSeconds);
    if (queue.tracks[0] !== track) {
      queue.playing = Boolean(queue.tracks.length);
      return;
    }
    ensurePlayer(guild, queue);
    queue.player.play(resource);
    queue.resource = resource;
    queue.nowPlaying = track;
    queue.playing = true;
  } catch (error) {
    queue.playing = false;
    advanceQueueTrack(queue.tracks, track);
    scheduleNextTrack(guild, queue, 1_000);
    throw error;
  }
}

async function restartCurrentTrack(queue) {
  const track = queue.tracks[0];
  if (!queue.playing || !track || !queue.player) return false;
  const state = queue.player.state;
  if (state.status !== AudioPlayerStatus.Playing && state.status !== AudioPlayerStatus.Buffering) return false;
  const seekSeconds = Math.max(0, state.resource.playbackDuration / 1000);
  const previousProcess = queue.ffmpegProcess;
  const resource = await createTrackResource(queue, track, seekSeconds);
  if (queue.tracks[0] !== track) {
    stopFfmpeg(queue.ffmpegProcess);
    return false;
  }
  queue.restarting = true;
  try {
    queue.player.play(resource);
    queue.resource = resource;
    stopFfmpeg(previousProcess);
  } finally {
    queue.restarting = false;
  }
  return true;
}

async function ensureConnection(interaction) {
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const voiceChannel = member.voice.channel;
  if (!voiceChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voiceChannel.type)) {
    throw new Error("Musisz znajdowac sie na kanale glosowym.");
  }

  return connectToChannel(interaction.guild, voiceChannel);
}

function watchConnection(guild, queue, connection) {
  connection.on("error", (error) => {
    console.error(`[music] Błąd połączenia głosowego na serwerze ${guild.id}:`, error);
  });
  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (queues.get(guild.id) !== queue || queue.connection !== connection) return;
      try {
        const homeChannel = await guild.channels.fetch(defaultVoiceChannelId);
        if (!homeChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(homeChannel.type)) {
          throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
        }
        await connectToChannel(guild, homeChannel);
      } catch (error) {
        console.error("[music] Nie udalo sie wrocic na domyslny kanal glosowy:", error);
      }
    }
  });
}

async function connectToChannel(guild, voiceChannel) {
  if (!voiceChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voiceChannel.type)) {
    throw new Error("Wybrany kanal nie jest kanalem glosowym.");
  }

  const queue = getQueue(guild.id);
  let connection = getVoiceConnection(guild.id);
  queue.expectedChannelId = voiceChannel.id;
  try {
    if (!connection) {
      connection = joinVoiceChannel({
        channelId: voiceChannel.id,
        guildId: guild.id,
        adapterCreator: guild.voiceAdapterCreator,
        selfDeaf: true,
      });
      queue.connection = connection;
      watchConnection(guild, queue, connection);
    } else if (
      connection.joinConfig.channelId !== voiceChannel.id ||
      connection.state.status === VoiceConnectionStatus.Disconnected ||
      connection.state.status === VoiceConnectionStatus.Destroyed
    ) {
      if (!connection.rejoin({ channelId: voiceChannel.id, selfDeaf: true, selfMute: false })) {
        connection.destroy();
        connection = joinVoiceChannel({
          channelId: voiceChannel.id,
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
          selfDeaf: true,
        });
        queue.connection = connection;
        watchConnection(guild, queue, connection);
      }
    }

    queue.connection = connection;
    if (connection.state.status !== VoiceConnectionStatus.Ready) {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    }
    if (queue.player) connection.subscribe(queue.player);
    queue.expectedChannelId = null;
  } catch (error) {
    queue.expectedChannelId = null;
    throw error;
  }
  return connection;
}

async function handleJoin(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const member = await interaction.guild.members.fetch(interaction.user.id);
  const voiceChannel = member.voice.channel;
  if (!voiceChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voiceChannel.type)) {
    throw new Error("Najpierw dolacz do kanalu glosowego.");
  }

  await connectToChannel(interaction.guild, voiceChannel);
  const queue = getQueue(interaction.guildId);
  queue.requestedByUserId = interaction.user.id;
  queue.requestedChannelId = voiceChannel.id;
  const currentMember = await interaction.guild.members.fetch(interaction.user.id);
  if (currentMember.voice.channelId !== voiceChannel.id) {
    queue.requestedByUserId = null;
    queue.requestedChannelId = null;
    const homeChannel = await interaction.guild.channels.fetch(defaultVoiceChannelId);
    if (!homeChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(homeChannel.type)) {
      throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
    }
    await connectToChannel(interaction.guild, homeChannel);
    await interaction.editReply({ content: "Opusciles kanal podczas dolaczania. Wrocilem na kanal domyslny." });
    return;
  }
  await interaction.editReply({
    content: `Dolaczylem do kanalu ${voiceChannel}. Gdy go opuscisz, wroce na <#${defaultVoiceChannelId}>.`,
  });
}

async function handleVoiceStateUpdate(oldState, newState) {
  const guild = newState.guild;
  const queue = queues.get(guild.id);
  if (!queue) return;

  if (newState.id === guild.client.user?.id) {
    if (
      oldState.channelId &&
      !newState.channelId &&
      !queue.expectedChannelId &&
      queue.connection?.joinConfig.channelId === oldState.channelId
    ) {
      queue.requestedByUserId = null;
      queue.requestedChannelId = null;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (queues.get(guild.id) !== queue || queue.expectedChannelId) return;
      const homeChannel = await guild.channels.fetch(defaultVoiceChannelId);
      if (!homeChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(homeChannel.type)) {
        throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
      }
      await connectToChannel(guild, homeChannel);
    }
    return;
  }

  if (
    queue.requestedByUserId === newState.id &&
    oldState.channelId === queue.requestedChannelId &&
    newState.channelId !== queue.requestedChannelId
  ) {
    queue.requestedByUserId = null;
    queue.requestedChannelId = null;
    const homeChannel = await guild.channels.fetch(defaultVoiceChannelId);
    if (!homeChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(homeChannel.type)) {
      throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
    }
    await connectToChannel(guild, homeChannel);
  }
}

async function handlePlay(interaction) {
  await interaction.deferReply();
  const queue = getQueue(interaction.guildId);
  queue.guild = interaction.guild;
  await initializeCpuGuard(interaction.guild, queue);
  if (queue.cpuGuardTripped) {
    await interaction.editReply({
      content: "Muzyka jest zablokowana przez ochronę CPU. Administrator może użyć `/musicguard reset` po zmniejszeniu obciążenia serwera.",
    });
    return;
  }
  const title = interaction.options.getString("utwor", true).trim();
  const artist = interaction.options.getString("wykonawca")?.trim() ?? "";
  const query = getYoutubeVideoId(title) ? title : buildTrackSearchQuery(title, artist);
  const track = await resolveTrack(query);
  await ensureConnection(interaction);
  const alreadyPlaying = queue.playing;
  queue.tracks.push(track);

  if (!alreadyPlaying) {
    await playCurrent(interaction.guild);
  }

  const embed = new EmbedBuilder()
    .setColor(alreadyPlaying ? 0x5865F2 : 0xED4245)
    .setTitle(alreadyPlaying ? "Dodano do kolejki" : "Teraz odtwarzane")
    .setDescription(`[${track.title}](${track.url})`)
    .addFields({ name: "Czas", value: track.duration, inline: true });
  await interaction.editReply({ embeds: [embed] });
}

async function handleSkip(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  if (!queue.player || !queue.tracks.length) {
    await interaction.editReply({ content: "Nie odtwarzam teraz zadnego utworu." });
    return;
  }
  stopFfmpeg(queue.ffmpegProcess);
  queue.player.stop(true);
  await interaction.editReply({ content: "Pominieto aktualny utwor." });
}

async function handleStop(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  clearAdvanceTimer(queue);
  queue.tracks = [];
  queue.nowPlaying = null;
  stopFfmpeg(queue.ffmpegProcess);
  if (queue.player) queue.player.stop(true);
  await interaction.editReply({ content: "Zatrzymano odtwarzanie i wyczyszczono kolejke." });
}

async function handleQueue(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  if (!queue.tracks.length) {
    await interaction.editReply({ content: "Kolejka jest pusta." });
    return;
  }
  const lines = queue.tracks.slice(0, 10).map((track, index) =>
    `${index + 1}. ${track.url ? `[${track.title}](${track.url})` : track.title} - ${track.duration}`
  );
  const embed = new EmbedBuilder()
    .setColor(0x5865F2)
    .setTitle("Kolejka muzyczna")
    .setDescription(lines.join("\n"));
  await interaction.editReply({ embeds: [embed] });
}

async function handlePause(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  if (!queue.player || !queue.player.pause()) {
    await interaction.editReply({ content: "Nie moge teraz zapauzowac odtwarzania." });
    return;
  }
  await interaction.editReply({ content: "Odtwarzanie zostalo zapauzowane." });
}

async function handleResume(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getVoiceConnection(interaction.guildId);
  const current = getQueue(interaction.guildId);
  if (!queue || !current.player || !current.player.unpause()) {
    await interaction.editReply({ content: "Nie moge teraz wznowic odtwarzania." });
    return;
  }
  await interaction.editReply({ content: "Odtwarzanie zostalo wznowione." });
}

async function handleLeave(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const connection = getVoiceConnection(interaction.guildId);
  const queue = getQueue(interaction.guildId);
  clearAdvanceTimer(queue);
  queue.tracks = [];
  queue.nowPlaying = null;
  stopFfmpeg(queue.ffmpegProcess);
  if (queue.player) queue.player.stop(true);
  if (connection) connection.destroy();
  removeQueue(interaction.guildId);
  await interaction.editReply({ content: "Opuszczono kanal glosowy." });
}

async function handleDiagnostic(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  const connection = getVoiceConnection(interaction.guildId);
  const nodeSupported = isSupportedNodeVersion(process.versions.node);
  const ffmpeg = spawnSync("ffmpeg", ["-version"], { encoding: "utf8", timeout: 3_000 });
  const ffmpegVersion = ffmpeg.status === 0 ? ffmpeg.stdout.match(/ffmpeg version ([^\s]+)/)?.[1] : null;
  let opusAvailable = true;
  try {
    require.resolve("@discordjs/opus");
  } catch {
    opusAvailable = false;
  }

  const lines = [
    `${nodeSupported ? "OK" : "FAIL"} Node.js ${process.versions.node} (wymagane 22.22.2+, 24.15.0+ lub 26+)`,
    `${opusAvailable ? "OK" : "FAIL"} @discordjs/opus ${opusAvailable ? "jest zainstalowany" : "brak enkodera Opus"}`,
    `${ffmpegVersion ? "OK" : "FAIL"} FFmpeg ${ffmpegVersion || "brak w PATH"}`,
    `Połączenie głosowe: ${connection?.state.status ?? "brak"}`,
    `Kanał bota: ${connection?.joinConfig.channelId ? `<#${connection.joinConfig.channelId}>` : "brak"}`,
    `Odtwarzacz: ${queue.player?.state.status ?? "nieutworzony"}`,
    `Kolejka: ${queue.tracks.length}; utwór: ${queue.nowPlaying?.title ?? "brak"}`,
    `Ochrona CPU: ${queue.cpuGuardTripped ? `muzyka zablokowana (${queue.cpuGuardReason ?? "limit"})` : "aktywna"}; ostatni pomiar: ${queue.cpuUsagePercent === null ? "oczekuje" : `${queue.cpuUsagePercent.toFixed(1)}% / ${cpuGuardLimitPercent}%`}`,
    `Głośność: ${Math.round(queue.volume * 100)}%; efekt: ${equalizerPresets[queue.effect]?.name ?? queue.effect}; bas: ${queue.bass}/20`,
    `Wyciszenie serwerowe bota: ${interaction.guild.members.me?.voice.serverMute ? "TAK" : "nie"}`,
    ...(queue.lastError ? [`Ostatni błąd audio: ${queue.lastError}`] : []),
  ];

  const channelId = connection?.joinConfig.channelId;
  const channel = channelId ? interaction.guild.channels.cache.get(channelId) : null;
  const member = interaction.guild.members.me;
  if (channel && member) {
    const permissions = channel.permissionsFor(member);
    lines.push(`Uprawnienie Connect: ${permissions?.has("Connect") ? "OK" : "BRAK"}`);
    lines.push(`Uprawnienie Speak: ${permissions?.has("Speak") ? "OK" : "BRAK"}`);
  }
  if (!ffmpegVersion && (queue.effect !== "off" || queue.bass > 0 || queue.volume !== 1)) {
    lines.push("FFmpeg jest wymagany dla filtrów i regulacji głośności.");
  }
  await interaction.editReply({ content: `\`\`\`\n${lines.join("\n")}\n\`\`\`` });
}

async function handleEqualizer(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  const preset = interaction.options.getString("preset", true);
  if (!equalizerPresets[preset]) throw new Error("Nieznany preset korektora.");
  const previousEffect = queue.effect;
  queue.effect = preset;
  try {
    const updated = await restartCurrentTrack(queue);
    await interaction.editReply({
      content: `Efekt ustawiony: **${equalizerPresets[preset].name}**${queue.playing && !updated ? " (zostanie użyty przy następnym utworze)." : ""}`,
    });
  } catch (error) {
    queue.effect = previousEffect;
    throw error;
  }
}

async function handleVolume(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  const level = interaction.options.getInteger("poziom");
  if (level === null) {
    await interaction.editReply({ content: `Głośność: **${Math.round(queue.volume * 100)}%**.` });
    return;
  }
  const previousVolume = queue.volume;
  queue.volume = level / 100;
  try {
    if (queue.resource?.volume) {
      queue.resource.volume.setVolume(queue.volume);
    } else if (queue.playing) {
      await restartCurrentTrack(queue);
    }
    musicSettings.setVolume(interaction.guildId, queue.volume);
  } catch (error) {
    queue.volume = previousVolume;
    if (queue.resource?.volume) queue.resource.volume.setVolume(previousVolume);
    throw error;
  }
  await interaction.editReply({ content: `Głośność ustawiona na **${level}%**.` });
}

async function handleBass(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  const level = interaction.options.getInteger("poziom");
  if (level === null) {
    await interaction.editReply({ content: `Dodatkowy bas: **${queue.bass}/20**.` });
    return;
  }
  const previousBass = queue.bass;
  queue.bass = level;
  try {
    const updated = await restartCurrentTrack(queue);
    await interaction.editReply({
      content: `Dodatkowy bas ustawiony na **${level}/20**${queue.playing && !updated ? " (zostanie użyty przy następnym utworze)." : ""}`,
    });
  } catch (error) {
    queue.bass = previousBass;
    throw error;
  }
}

async function handleTone(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  queue.guild = interaction.guild;
  await initializeCpuGuard(interaction.guild, queue);
  if (queue.cpuGuardTripped) {
    await interaction.editReply({ content: "Odtwarzanie testowe jest zablokowane przez ochronę CPU." });
    return;
  }
  if (queue.playing || queue.tracks.length) {
    await interaction.editReply({ content: "Zatrzymaj bieżący utwór przed uruchomieniem testu dźwięku." });
    return;
  }
  await ensureConnection(interaction);
  const ffmpeg = spawn("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
    "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "2", "pipe:1",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let spawnError;
  try {
    await new Promise((resolve, reject) => {
      ffmpeg.once("spawn", resolve);
      ffmpeg.once("error", reject);
    });
  } catch (error) {
    spawnError = error;
  }
  if (spawnError) throw new Error(`Nie można uruchomić testu audio przez FFmpeg: ${spawnError.message}`);

  ensurePlayer(interaction.guild, queue);
  queue.ffmpegProcess = ffmpeg;
  ffmpeg.once("close", (code) => {
    if (queue.ffmpegProcess === ffmpeg) queue.ffmpegProcess = null;
    if (code !== 0) {
      queue.lastError = `Testowy FFmpeg zakończył się kodem ${code}.`;
      console.error("[music] Błąd tonu testowego:", queue.lastError);
    }
  });
  queue.resource = createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw, inlineVolume: true });
  queue.resource.volume.setVolume(1);
  queue.player.play(queue.resource);
  queue.playing = true;
  queue.nowPlaying = null;
  await interaction.editReply({ content: "Odtwarzam 5-sekundowy ton testowy na kanale głosowym." });
}

async function handleMusicGuardReset(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
    await interaction.editReply("Tylko administrator z uprawnieniem Zarządzaj serwerem może zresetować ochronę CPU.");
    return;
  }

  try {
    await fs.unlink(cpuGuardStatePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const queue = getQueue(interaction.guildId);
  queue.cpuGuardTripped = false;
  queue.cpuGuardReason = null;
  await start(interaction.guild);
  await interaction.editReply("Ochrona CPU została zresetowana. Monitor sprawdzi obciążenie i wyłączy muzykę ponownie, jeśli osiągnie 35%.");
}

async function handleInteraction(interaction) {
  try {
    switch (interaction.commandName) {
      case "play": await handlePlay(interaction); break;
      case "join": await handleJoin(interaction); break;
      case "skip": await handleSkip(interaction); break;
      case "stop": await handleStop(interaction); break;
      case "queue": await handleQueue(interaction); break;
      case "pause": await handlePause(interaction); break;
      case "resume": await handleResume(interaction); break;
      case "leave": await handleLeave(interaction); break;
      case "diag": await handleDiagnostic(interaction); break;
      case "eq": await handleEqualizer(interaction); break;
      case "volume": await handleVolume(interaction); break;
      case "bass": await handleBass(interaction); break;
      case "tone": await handleTone(interaction); break;
      case "musicguard": await handleMusicGuardReset(interaction); break;
    }
  } catch (error) {
    console.error("[music] Blad komendy:", error);
    const content = `Nie udalo sie wykonac polecenia muzycznego: ${error.message}`;
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content });
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral });
    }
  }
}

async function start(guild) {
  const queue = getQueue(guild.id);
  queue.guild = guild;
  await initializeCpuGuard(guild, queue);
  if (queue.cpuGuardTripped) {
    console.warn(`[cpu-guard] Automatyczna muzyka pozostaje wyłączona. Użyj /musicguard reset po sprawdzeniu obciążenia.`);
    return;
  }

  const voiceChannel = await guild.channels.fetch(defaultVoiceChannelId);
  if (!voiceChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voiceChannel.type)) {
    throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
  }
  await connectToChannel(guild, voiceChannel);
  const tracks = getLocalMusicTracks();
  if (tracks.length === 0) {
    console.warn(`[music] Brak lokalnych utworów w ${localMusicDirectory}; dodaj pliki audio do folderu.`);
    return;
  }

  if (!queue.tracks.some((track) => track.loop)) {
    queue.tracks.push(...tracks);
  }
  console.info(`[music] Zapętlam ${tracks.length} lokalnych utworów na kanale ${defaultVoiceChannelId}.`);
  await playCurrent(guild);
}

module.exports = {
  buildTrackSearchQuery,
  advanceQueueTrack,
  createAudioFilters,
  getLocalMusicTracks,
  getTrackUrl,
  respondToAutocomplete,
  pipeAudioInput,
  canPlayOpusWithoutTranscoding,
  handles,
  isSupportedNodeVersion,
  mergeCommands,
  handleAutocomplete,
  handleInteraction,
  handleVoiceStateUpdate,
  start,
  createTrackChoices,
};
