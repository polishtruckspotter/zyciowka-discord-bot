const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough, Writable } = require("node:stream");
const test = require("node:test");
const { createMusicSettings } = require("../src/music-settings");
const {
  advanceQueueTrack,
  buildTrackSearchQuery,
  canPlayOpusWithoutTranscoding,
  createAudioFilters,
  createTrackChoices,
  getLocalMusicTracks,
  getTrackUrl,
  handles,
  isSupportedNodeVersion,
  mergeCommands,
  pipeAudioInput,
  respondToAutocomplete,
} = require("../src/music");

test("music volume defaults to 20 percent and persists separately for each server", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "discord-music-settings-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settingsPath = path.join(directory, "music-volume.json");
  const settings = createMusicSettings(settingsPath);

  assert.equal(settings.getVolume("guild-one"), 0.2);
  settings.setVolume("guild-one", 0.35);
  settings.setVolume("guild-two", 0);

  const reloadedSettings = createMusicSettings(settingsPath);
  assert.equal(reloadedSettings.getVolume("guild-one"), 0.35);
  assert.equal(reloadedSettings.getVolume("guild-two"), 0);
  assert.equal(reloadedSettings.getVolume("guild-three"), 0.2);
});

test("maps YouTube search results to unique Discord choices", () => {
  const choices = createTrackChoices([
    { type: "video", title: "Get Lucky", channel: { name: "Daft Punk" }, url: "https://youtu.be/ABCDEFGHIJK" },
    { type: "video", title: "Duplicate", url: "https://youtu.be/ABCDEFGHIJK" },
    { type: "playlist", title: "Playlist", url: "https://youtube.com/playlist" },
    { type: "video", title: "Instant Crush", url: "https://youtu.be/LMNOPQRSTUV" },
  ]);

  assert.deepEqual(choices, [
    { name: "Get Lucky — Daft Punk", value: "https://www.youtube.com/watch?v=ABCDEFGHIJK" },
    { name: "Instant Crush", value: "https://www.youtube.com/watch?v=LMNOPQRSTUV" },
  ]);
});

test("limits autocomplete choice names to Discord's 100-character limit", () => {
  const [choice] = createTrackChoices([
    { type: "video", title: "x".repeat(120), url: "https://youtu.be/ABCDEFGHIJK" },
  ]);

  assert.equal(choice.name.length, 100);
  assert.equal(choice.value, "https://www.youtube.com/watch?v=ABCDEFGHIJK");
});

test("loads supported local music files in a stable looping playlist", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "discord-music-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, "second.mp3"), "");
  writeFileSync(path.join(directory, "first.wav"), "");
  writeFileSync(path.join(directory, "first.opus"), "");
  writeFileSync(path.join(directory, "ignore.txt"), "");
  mkdirSync(path.join(directory, "nested"));
  writeFileSync(path.join(directory, "nested", "nested.mp3"), "");

  assert.deepEqual(
    getLocalMusicTracks(directory).map(({ title, loop, filePath }) => ({
      title,
      loop,
      extension: path.extname(filePath),
    })),
    [
      { title: "first", loop: true, extension: ".opus" },
      { title: "second", loop: true, extension: ".mp3" },
    ],
  );
});

test("repeats completed local tracks but drops a failed track", () => {
  const first = { title: "first", loop: true };
  const second = { title: "second", loop: true };
  const playlist = [first, second];

  assert.equal(advanceQueueTrack(playlist, first, true), true);
  assert.deepEqual(playlist, [second, first]);
  assert.equal(advanceQueueTrack(playlist, second), true);
  assert.deepEqual(playlist, [first]);
});

test("audio input stream errors are handled without becoming uncaught writable errors", async () => {
  const source = new PassThrough();
  const destination = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const pipelineError = new Promise((resolve) => {
    pipeAudioInput(source, destination, resolve);
  });

  source.destroy(new Error("source disconnected"));

  assert.match((await pipelineError).message, /source disconnected/);
  assert.equal(destination.destroyed, true);
});

test("pre-encoded Opus tracks bypass transcoding only with default playback settings", () => {
  const queue = { volume: 1 };

  assert.equal(canPlayOpusWithoutTranscoding("ogg/opus", queue, [], 0), true);
  assert.equal(canPlayOpusWithoutTranscoding("webm/opus", queue, [], 0), true);
  assert.equal(canPlayOpusWithoutTranscoding("ogg/opus", { volume: 0.8 }, [], 0), false);
  assert.equal(canPlayOpusWithoutTranscoding("ogg/opus", queue, ["bass=g=3"], 0), false);
  assert.equal(canPlayOpusWithoutTranscoding("ogg/opus", queue, [], 10), false);
  assert.equal(canPlayOpusWithoutTranscoding("arbitrary", queue, [], 0), false);
});

test("autocomplete returns before its deadline and tolerates expired interactions", async () => {
  let receivedChoices;
  await respondToAutocomplete(
    { respond: async (choices) => { receivedChoices = choices; } },
    new Promise(() => {}),
    5,
  );
  assert.deepEqual(receivedChoices, []);

  await assert.doesNotReject(respondToAutocomplete(
    {
      respond: async () => {
        throw Object.assign(new Error("Unknown interaction"), { code: 10062 });
      },
    },
    Promise.resolve([]),
  ));
});

test("/play accepts autocomplete on its required song option", () => {
  const playCommand = mergeCommands([]).find((command) => command.name === "play");
  const songOption = playCommand.options[0];
  const artistOption = playCommand.options[1];

  assert.equal(songOption.name, "utwor");
  assert.equal(songOption.required, true);
  assert.equal(songOption.autocomplete, true);
  assert.equal(artistOption.name, "wykonawca");
  assert.equal(artistOption.required, false);
  assert.equal(artistOption.autocomplete, true);
});

test("builds a combined search query from title and artist fields", () => {
  assert.equal(buildTrackSearchQuery(" Get Lucky ", " Daft Punk "), "Get Lucky Daft Punk");
});

test("uses the search-result URL when video metadata omits its URL", () => {
  assert.equal(
    getTrackUrl(undefined, "https://www.youtube.com/watch?v=CCHdMIEGaaM"),
    "https://www.youtube.com/watch?v=CCHdMIEGaaM",
  );
});

test("diagnostic accepts only Node versions supported by the music extractor", () => {
  assert.equal(isSupportedNodeVersion("22.22.1"), false);
  assert.equal(isSupportedNodeVersion("22.22.2"), true);
  assert.equal(isSupportedNodeVersion("24.14.9"), false);
  assert.equal(isSupportedNodeVersion("24.15.0"), true);
  assert.equal(isSupportedNodeVersion("26.0.0"), true);
});

test("registers music diagnostics and audio controls as slash commands", () => {
  const commands = mergeCommands([]);
  for (const name of ["diag", "eq", "tone", "volume", "bass", "musicguard"]) {
    assert.ok(commands.some((command) => command.name === name), `missing /${name}`);
    assert.equal(handles(name), true);
  }

  const eqCommand = commands.find((command) => command.name === "eq");
  assert.ok(eqCommand.options[0].choices.some((choice) => choice.value === "nightcore"));
  const cpuGuardCommand = commands.find((command) => command.name === "musicguard");
  assert.equal(cpuGuardCommand.default_member_permissions !== undefined, true);
  assert.equal(cpuGuardCommand.options[0].name, "reset");
});

test("builds FFmpeg filters from the selected equalizer preset and bass level", () => {
  assert.deepEqual(createAudioFilters({ effect: "pop", bass: 4 }), [
    "bass=g=3,equalizer=f=1500:t=q:w=1:g=3,treble=g=3",
    "bass=g=4",
  ]);
  assert.deepEqual(createAudioFilters({ effect: "off", bass: 0 }), []);
});
