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
} = require("@discordjs/voice");
const play = require("play-dl");
const {
  EmbedBuilder,
  SlashCommandBuilder,
  ChannelType,
  MessageFlags,
} = require("discord.js");

const queues = new Map();
const defaultVoiceChannelId = "1561435547753521315";
const voiceCommands = new Set(["play", "join", "skip", "stop", "queue", "pause", "resume", "leave"]);

function getQueue(guildId) {
  if (!queues.has(guildId)) {
    queues.set(guildId, {
      tracks: [],
      player: null,
      connection: null,
      playing: false,
      requestedByUserId: null,
      requestedChannelId: null,
      expectedChannelId: null,
    });
  }
  return queues.get(guildId);
}

function removeQueue(guildId) {
  queues.delete(guildId);
}

function mergeCommands(commands) {
  const musicCommands = [
    new SlashCommandBuilder()
      .setName("play")
      .setDescription("Odtwarza utwor lub dodaje go do kolejki")
      .addStringOption((option) => option.setName("utwor").setDescription("Tytul, YouTube lub link").setRequired(true)),
    new SlashCommandBuilder().setName("join").setDescription("Dolacza do Twojego kanalu glosowego"),
    new SlashCommandBuilder().setName("skip").setDescription("Pomija aktualny utwor"),
    new SlashCommandBuilder().setName("stop").setDescription("Zatrzymuje muzyke i usuwa kolejke"),
    new SlashCommandBuilder().setName("queue").setDescription("Pokazuje kolejke utworow"),
    new SlashCommandBuilder().setName("pause").setDescription("Pauzuje odtwarzanie"),
    new SlashCommandBuilder().setName("resume").setDescription("Wznawia odtwarzanie"),
    new SlashCommandBuilder().setName("leave").setDescription("Wychodzi z kanalu glosowego"),
  ].map((command) => command.toJSON());

  return [...commands, ...musicCommands];
}

function handles(commandName) {
  return voiceCommands.has(commandName);
}

async function resolveTrack(query) {
  const validated = play.yt_validate(query);
  let video;

  if (validated === "video") {
    video = await play.video_info(query);
  } else {
    const results = await play.search(query, { limit: 1, source: { youtube: "video" } });
    if (!results.length) {
      throw new Error("Nie znaleziono utworu.");
    }
    video = await play.video_info(results[0].url);
  }

  return {
    title: video.video_details.title || "Nieznany utwor",
    url: video.video_details.url,
    duration: video.video_details.durationRaw || "?"
  };
}

async function playCurrent(guild) {
  const queue = getQueue(guild.id);
  if (!queue.connection || queue.playing || !queue.tracks.length) {
    return;
  }

  queue.playing = true;
  const track = queue.tracks[0];
  const stream = await play.stream(track.url);
  const resource = await demuxProbe(stream.stream).then((probe) =>
    createAudioResource(probe.stream, { inputType: probe.type })
  );

  if (!queue.player) {
    queue.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
    });
    queue.connection.subscribe(queue.player);

    queue.player.on(AudioPlayerStatus.Idle, () => {
      queue.tracks.shift();
      queue.playing = false;
      if (queue.tracks.length) {
        playCurrent(guild).catch((error) => {
          console.error("[music] Nie udało się odtworzyc kolejnego utworu:", error.message);
          queue.tracks.shift();
          queue.playing = false;
        });
      }
    });

    queue.player.on("error", (error) => {
      console.error("[music] Blad odtwarzacza:", error.message);
      queue.tracks.shift();
      queue.playing = false;
    });
  }

  queue.player.play(resource);
  queue.nowPlaying = track;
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
  const query = interaction.options.getString("utwor", true).trim();
  const track = await resolveTrack(query);
  await ensureConnection(interaction);
  const queue = getQueue(interaction.guildId);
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
  queue.player.stop(true);
  await interaction.editReply({ content: "Pominieto aktualny utwor." });
}

async function handleStop(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const queue = getQueue(interaction.guildId);
  queue.tracks = [];
  queue.nowPlaying = null;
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
    `${index + 1}. [${track.title}](${track.url}) - ${track.duration}`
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
  queue.tracks = [];
  queue.nowPlaying = null;
  if (queue.player) queue.player.stop(true);
  if (connection) connection.destroy();
  removeQueue(interaction.guildId);
  await interaction.editReply({ content: "Opuszczono kanal glosowy." });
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
  const voiceChannel = await guild.channels.fetch(defaultVoiceChannelId);
  if (!voiceChannel || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voiceChannel.type)) {
    throw new Error(`Nie znaleziono domyslnego kanalu glosowego ${defaultVoiceChannelId}.`);
  }
  await connectToChannel(guild, voiceChannel);
}

module.exports = {
  handles,
  mergeCommands,
  handleInteraction,
  handleVoiceStateUpdate,
  start,
};
