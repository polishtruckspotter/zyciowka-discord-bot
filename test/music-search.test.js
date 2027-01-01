const assert = require("node:assert/strict");
const test = require("node:test");
const { createAudioFilters, createTrackChoices, handles, mergeCommands } = require("../src/music");

test("maps YouTube search results to unique Discord choices", () => {
  const choices = createTrackChoices([
    { type: "video", title: "Get Lucky", channel: { name: "Daft Punk" }, url: "https://youtu.be/one" },
    { type: "video", title: "Duplicate", url: "https://youtu.be/one" },
    { type: "playlist", title: "Playlist", url: "https://youtube.com/playlist" },
    { type: "video", title: "Instant Crush", url: "https://youtu.be/two" },
  ]);

  assert.deepEqual(choices, [
    { name: "Get Lucky — Daft Punk", value: "https://youtu.be/one" },
    { name: "Instant Crush", value: "https://youtu.be/two" },
  ]);
});

test("limits autocomplete choice names to Discord's 100-character limit", () => {
  const [choice] = createTrackChoices([
    { type: "video", title: "x".repeat(120), url: "https://youtu.be/long" },
  ]);

  assert.equal(choice.name.length, 100);
  assert.equal(choice.value, "https://youtu.be/long");
});

test("/play accepts autocomplete on its required song option", () => {
  const playCommand = mergeCommands([]).find((command) => command.name === "play");
  const songOption = playCommand.options[0];

  assert.equal(songOption.name, "utwor");
  assert.equal(songOption.required, true);
  assert.equal(songOption.autocomplete, true);
});

test("registers music diagnostics and audio controls as slash commands", () => {
  const commands = mergeCommands([]);
  for (const name of ["diag", "eq", "tone", "volume", "bass"]) {
    assert.ok(commands.some((command) => command.name === name), `missing /${name}`);
    assert.equal(handles(name), true);
  }

  const eqCommand = commands.find((command) => command.name === "eq");
  assert.ok(eqCommand.options[0].choices.some((choice) => choice.value === "nightcore"));
});

test("builds FFmpeg filters from the selected equalizer preset and bass level", () => {
  assert.deepEqual(createAudioFilters({ effect: "pop", bass: 4 }), [
    "bass=g=3,equalizer=f=1500:t=q:w=1:g=3,treble=g=3",
    "bass=g=4",
  ]);
  assert.deepEqual(createAudioFilters({ effect: "off", bass: 0 }), []);
});
