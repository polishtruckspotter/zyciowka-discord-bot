const assert = require("node:assert/strict");
const test = require("node:test");
const { EmbedBuilder } = require("discord.js");
const {
  mafiaMapAttachmentName,
  mafiaMapAttachmentUrl,
  mafiaMapFileName,
} = require("../src/mafia-map");

test("mafia map keeps its local filename and uses a URL-safe Discord attachment name", () => {
  assert.equal(mafiaMapFileName, "mapa mafii.png");
  assert.equal(mafiaMapAttachmentName, "mapa-mafii.png");
  assert.deepEqual(
    new EmbedBuilder().setImage(mafiaMapAttachmentUrl).toJSON().image,
    { url: "attachment://mapa-mafii.png" },
  );
});
