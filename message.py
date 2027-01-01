import asyncio
import importlib.metadata
import os
import random
import shutil
import sys
from dataclasses import dataclass

import discord
from discord import FFmpegPCMAudio, PCMVolumeTransformer, app_commands
from discord.ext import commands

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

# ========== CONFIG ==========
TOKEN = os.getenv("DISCORD_TOKEN")
VOICE_CHANNEL_ID = int(os.getenv("VOICE_CHANNEL_ID", "1561435547753521315"))
MUSIC_FOLDER = os.getenv("MUSIC_FOLDER", "music")
DOWNLOADED_MUSIC_FOLDER = os.getenv("DOWNLOADED_MUSIC_FOLDER", "music_downloads")
MUSIC_FOLDERS = tuple(dict.fromkeys((MUSIC_FOLDER, DOWNLOADED_MUSIC_FOLDER)))
DEFAULT_TRACK = (os.getenv("DEFAULT_TRACK") or "").strip() or None
DEFAULT_VOLUME = 1.0
SHUFFLE = True
MAX_FAILURES = 5
TRACK_PICKER_PAGE_SIZE = 25
AUDIO_EXTS = (".mp3", ".wav", ".flac", ".ogg", ".m4a", ".aac", ".opus", ".webm", ".wma", ".aiff")
FFMPEG_OPTS = "-vn -loglevel warning"
# ============================

# Efekty: nazwa -> (opis, filtr FFmpeg, zmiana tempa)
EFFECTS = {
    "off": ("Bez efektu", "", 1.0),
    "bassboost": ("Bass boost", "bass=g=8", 1.0),
    "bass-mocny": ("Mocny bass boost", "bass=g=15", 1.0),
    "treble": ("Wysokie tony", "treble=g=6", 1.0),
    "pop": ("Pop", "bass=g=3,equalizer=f=1500:t=q:w=1:g=3,treble=g=3", 1.0),
    "rock": ("Rock", "bass=g=5,equalizer=f=800:t=q:w=1:g=-3,treble=g=5", 1.0),
    "vocal": ("Wyraźny wokal", "equalizer=f=2500:t=q:w=1:g=6,bass=g=-3", 1.0),
    "nightcore": ("Nightcore", "aresample=48000,asetrate=60000,aresample=48000", 1.25),
    "slowed": ("Slowed + reverb", "aresample=48000,asetrate=40800,aresample=48000,aecho=0.8:0.8:60:0.3", 0.85),
    "8d": ("8D", "apulsator=hz=0.1", 1.0),
    "echo": ("Echo", "aecho=0.8:0.7:300:0.35", 1.0),
    "radio": ("Stare radio", "highpass=f=300,lowpass=f=3000", 1.0),
    "karaoke": ("Karaoke (ścisza wokal)", "pan=stereo|c0=c0-c1|c1=c1-c0", 1.0),
}

if not TOKEN:
    raise SystemExit("Brak DISCORD_TOKEN. Ustaw go w pliku .env albo w zmiennych środowiskowych.")

intents = discord.Intents.default()
intents.message_content = True
bot = commands.Bot(command_prefix=["/", "!"], intents=intents, help_command=None)
ADMIN = commands.has_permissions(administrator=True)

# ========== STATE ==========
@dataclass
class Track:
    title: str
    source: str


class MusicState:
    def __init__(self):
        self.reset()

    def reset(self):
        self.volume = DEFAULT_VOLUME
        self.loop = "off"          # "off" | "one" | "all"
        self.folder = []
        self.folder_index = 0
        self.queue = []
        self.current = None
        self.halted = False        # True after /stop: nothing plays automatically
        self.skipping = False      # True when the last stop was caused by /skip
        self.effect = "off"        # key from EFFECTS
        self.bass = 0              # extra bass in dB, set by /bass
        self.joined_by_id = None
        self.joined_guild_id = None
        self.joined_channel_id = None
        self.intentional_disconnect = False
        self.playback_done = asyncio.Event()
        self.playback_done.set()


state = MusicState()
play_lock = asyncio.Lock()         # only one start_track runs at a time
default_path = None


def get_music_files():
    return sorted(
        os.path.join(folder, filename)
        for folder in MUSIC_FOLDERS
        if os.path.isdir(folder)
        for filename in os.listdir(folder)
        if filename.lower().endswith(AUDIO_EXTS)
        and os.path.isfile(os.path.join(folder, filename))
    )


class MusicTrackSelect(discord.ui.Select):
    def __init__(self, picker):
        self.picker = picker
        first_track = picker.page * TRACK_PICKER_PAGE_SIZE
        page_tracks = picker.track_paths[first_track:first_track + TRACK_PICKER_PAGE_SIZE]
        options = []
        for index, path in enumerate(page_tracks, start=first_track):
            label = os.path.basename(path)
            if len(label) > 100:
                label = f"{label[:97]}..."
            folder_name = os.path.basename(os.path.dirname(path)) or "muzyka"
            options.append(discord.SelectOption(
                label=label,
                description=folder_name[:100],
                value=str(index),
            ))
        super().__init__(
            placeholder=f"Wybierz utwór (strona {picker.page + 1}/{picker.page_count})",
            min_values=1,
            max_values=1,
            options=options,
        )

    async def callback(self, interaction):
        await self.picker.play_selected(interaction, int(self.values[0]))


class MusicPickerPageButton(discord.ui.Button):
    def __init__(self, picker, direction):
        self.picker = picker
        self.direction = direction
        label = "Poprzednia" if direction < 0 else "Następna"
        disabled = picker.page == 0 if direction < 0 else picker.page + 1 >= picker.page_count
        super().__init__(label=label, style=discord.ButtonStyle.secondary, disabled=disabled)

    async def callback(self, interaction):
        self.picker.page = max(0, min(self.picker.page + self.direction, self.picker.page_count - 1))
        self.picker.refresh_items()
        await interaction.response.edit_message(embed=self.picker.create_embed(), view=self.picker)


class MusicTrackPicker(discord.ui.View):
    def __init__(self, user_id, track_paths):
        super().__init__(timeout=120)
        self.user_id = user_id
        self.track_paths = track_paths
        self.page = 0
        self.page_count = (len(track_paths) + TRACK_PICKER_PAGE_SIZE - 1) // TRACK_PICKER_PAGE_SIZE
        self.prompt_message = None
        self.refresh_items()

    def refresh_items(self):
        self.clear_items()
        self.add_item(MusicTrackSelect(self))
        if self.page_count > 1:
            self.add_item(MusicPickerPageButton(self, -1))
            self.add_item(MusicPickerPageButton(self, 1))

    def create_embed(self):
        return discord.Embed(
            title="Wybierz utwór",
            description=f"Wybierz standardowy utwór z folderu muzyki. Strona {self.page + 1}/{self.page_count}.",
            color=discord.Color.blurple(),
        )

    async def interaction_check(self, interaction):
        if interaction.user.id != self.user_id:
            await interaction.response.send_message("To menu wyboru muzyki nie należy do Ciebie.", ephemeral=True)
            return False
        return True

    async def play_selected(self, interaction, index):
        if interaction.guild is None or index < 0 or index >= len(self.track_paths):
            await interaction.response.send_message("Nie udało się odczytać wybranego utworu.", ephemeral=True)
            return
        path = self.track_paths[index]
        if not os.path.isfile(path):
            await interaction.response.edit_message(
                content="Tego pliku już nie ma. Uruchom ponownie `/play` i wybierz inny utwór.",
                embed=None,
                view=None,
            )
            self.stop()
            return

        await interaction.response.defer(ephemeral=True)
        try:
            channel = await get_default_voice_channel(interaction.guild)
            voice_client = await connect_to(channel)
            was_playing = voice_client.is_playing() or voice_client.is_paused()
            track = Track(os.path.splitext(os.path.basename(path))[0], path)
            if was_playing:
                state.queue.append(track)
            else:
                state.queue.insert(0, track)
            state.halted = False
            if not was_playing:
                await play_next(voice_client)
        except Exception as error:
            print(f"[ERROR] Nie udało się odtworzyć wybranego utworu: {error}")
            await interaction.edit_original_response(
                content=f"Nie udało się odtworzyć wybranego utworu: {error}",
                embed=None,
                view=None,
            )
            self.stop()
            return

        self.stop()
        status = "Dodano do kolejki" if was_playing else "Teraz odtwarzane"
        await interaction.edit_original_response(
            content=f"**{status}:** {os.path.splitext(os.path.basename(path))[0]}",
            embed=None,
            view=None,
        )

    async def on_timeout(self):
        for item in self.children:
            item.disabled = True
        if self.prompt_message:
            try:
                await self.prompt_message.edit(view=self)
            except discord.HTTPException as error:
                print(f"[WARN] Nie udało się zamknąć wygasłego menu wyboru muzyki: {error}")


def load_folder():
    global default_path
    for folder in MUSIC_FOLDERS:
        os.makedirs(folder, exist_ok=True)
    files = get_music_files()
    if SHUFFLE:
        random.shuffle(files)
    state.folder = files
    state.folder_index = 0

    default_path = None
    if DEFAULT_TRACK:
        for folder in MUSIC_FOLDERS:
            candidate = os.path.join(folder, DEFAULT_TRACK)
            if os.path.isfile(candidate):
                default_path = candidate
                break
        if default_path:
            print(f"[INFO] Stała piosenka: {DEFAULT_TRACK}")
        else:
            print(f"[WARN] Nie znaleziono DEFAULT_TRACK: {DEFAULT_TRACK} w folderach {', '.join(MUSIC_FOLDERS)}")
    print(f"[INFO] Załadowano {len(files)} utworów z folderów: {', '.join(MUSIC_FOLDERS)}")


def next_track():
    if state.queue:
        return state.queue.pop(0)
    if default_path:
        return Track(os.path.basename(default_path), default_path)
    if not state.folder:
        return None
    if state.folder_index >= len(state.folder):
        if state.loop != "all":
            return None
        state.folder_index = 0
    path = state.folder[state.folder_index]
    state.folder_index += 1
    return Track(os.path.basename(path), path)


# ========== VOICE ==========
async def connect_to(channel):
    vc = channel.guild.voice_client
    if vc is None:
        return await channel.connect()
    if not vc.is_connected():
        await vc.disconnect(force=True)
        return await channel.connect()
    if vc.channel.id != channel.id:
        await vc.move_to(channel)
    return vc


async def get_default_voice_channel(guild):
    channel = guild.get_channel(VOICE_CHANNEL_ID)
    if channel is None:
        channel = await bot.fetch_channel(VOICE_CHANNEL_ID)
    if channel.guild.id != guild.id or not isinstance(channel, (discord.VoiceChannel, discord.StageChannel)):
        raise RuntimeError(f"Nie znaleziono domyślnego kanału głosowego {VOICE_CHANNEL_ID}.")
    return channel


def mark_intentional_disconnect():
    state.intentional_disconnect = True

    async def clear_flag():
        await asyncio.sleep(10)
        state.intentional_disconnect = False

    asyncio.create_task(clear_flag())


async def return_to_default_voice_channel(guild):
    state.joined_by_id = None
    state.joined_guild_id = None
    state.joined_channel_id = None
    channel = await get_default_voice_channel(guild)
    vc = await connect_to(channel)
    if not state.halted and not (vc.is_playing() or vc.is_paused()):
        await play_next(vc, replay=state.current)
    return vc


def _after_playback(coro_factory):
    """Returns the 'after' callback discord.py calls when audio ends."""
    def after(error):
        if error:
            print(f"[PLAYBACK ERROR] {error}")
        asyncio.run_coroutine_threadsafe(coro_factory(), bot.loop)
    return after


async def _watch_playback(vc, track):
    """Checks 3 seconds later that audio is really running."""
    await asyncio.sleep(3)
    if state.current is not track or not vc.is_connected():
        return
    if vc.is_playing() or vc.is_paused():
        print(f"[OK] Odtwarzanie trwa: {track.title}")
    else:
        print(f"[WARN] '{track.title}' nie gra po 3 s. Sprawdź błędy FFmpeg powyżej.")


class Player(PCMVolumeTransformer):
    """Volume control that also remembers the position in the song."""

    def __init__(self, source, volume, url, speed, position):
        super().__init__(source, volume=volume)
        self.url = url
        self.speed = speed
        self.position = position   # seconds of the original song

    def read(self):
        data = super().read()
        if data:
            self.position += 0.02 * self.speed
        return data


def make_player(url, position=0.0):
    """Builds the audio source with the current effects, starting at 'position'."""
    _, effect, speed = EFFECTS[state.effect]
    filters = [effect] if effect else []
    if state.bass:
        filters.append(f"bass=g={state.bass}")
    options = FFMPEG_OPTS
    if filters:
        filters.append("alimiter=level=disabled:limit=0.95")   # against distortion
        options += f' -af "{",".join(filters)}"'
    before = ""
    if position > 0:
        before += f" -ss {position:.2f}"
    source = FFmpegPCMAudio(url, before_options=before.strip() or None, options=options)
    return Player(source, state.volume, url, speed, position)


def apply_effects(vc):
    """Swaps the source of the current song, keeping the position."""
    old = vc.source if vc else None
    if not isinstance(old, Player) or not (vc.is_playing() or vc.is_paused()):
        return                      # the next song will use the new settings
    paused = vc.is_paused()
    vc.source = make_player(old.url, old.position)
    if paused:
        vc.pause()
    bot.loop.call_later(1, old.cleanup)


async def start_track(vc, track):
    player = make_player(track.source)

    playback_done = asyncio.Event()
    state.playback_done = playback_done
    try:
        vc.play(player, after=_after_playback(lambda: on_track_end(vc, playback_done)))
    except Exception:
        playback_done.set()
        raise
    state.current = track
    print(f"[PLAY] {track.title}")
    asyncio.create_task(_watch_playback(vc, track))


async def play_next(vc, replay=None):
    async with play_lock:
        track = replay
        failures = 0
        while True:
            if state.halted or not vc.is_connected():
                return
            if vc.is_playing() or vc.is_paused():
                return
            if track is None:
                track = next_track()
                if track is None:
                    state.current = None
                    return
            try:
                await start_track(vc, track)
                return
            except Exception as e:
                print(f"[ERROR] Nie udało się odtworzyć '{track.title}': {e}")
                track = None   # skip this track and try the next one
                failures += 1
                if failures >= MAX_FAILURES:
                    print("[ERROR] Zbyt wiele błędów z rzędu, przerywam. Sprawdź FFmpeg i pliki muzyczne.")
                    state.current = None
                    return
                await asyncio.sleep(1)


async def on_track_end(vc, playback_done):
    finished = state.current
    replay = None
    if state.loop == "one" and not state.skipping and not state.halted and finished:
        replay = finished
    state.skipping = False
    try:
        await play_next(vc, replay)
    finally:
        playback_done.set()


async def play_tone(vc, seconds=5):
    """Plays a test beep, then resumes whatever was playing before."""
    prev = state.current
    prev_halted = state.halted
    state.halted = True            # stops the queue/folder from starting during the beep

    if vc.is_playing() or vc.is_paused():
        vc.stop()
        for _ in range(100):       # wait up to 5 s for the old source to finish
            if not (vc.is_playing() or vc.is_paused()):
                break
            await asyncio.sleep(0.05)

    done = asyncio.Event()

    def after(error):
        if error:
            print(f"[PLAYBACK ERROR] tone: {error}")
        bot.loop.call_soon_threadsafe(done.set)

    source = FFmpegPCMAudio(
        f"sine=frequency=440:duration={seconds}",
        before_options="-f lavfi",
        options=FFMPEG_OPTS,
    )
    vc.play(PCMVolumeTransformer(source, volume=1.0), after=after)
    print("[TONE] Playing test tone")
    try:
        await asyncio.wait_for(done.wait(), timeout=seconds + 10)
    except asyncio.TimeoutError:
        print("[WARN] Tone did not finish in time")

    state.halted = prev_halted
    if vc.is_connected() and not state.halted:
        # if a request was queued during the beep, it goes first
        await play_next(vc, replay=None if state.queue else prev)


# ========== EVENTS ==========
_started = False


async def sync_commands():
    """Adds the commands to the "/" menu on every server. Returns a report."""
    report = []
    for guild in bot.guilds:
        try:
            bot.tree.copy_global_to(guild=guild)
            synced = await bot.tree.sync(guild=guild)
            report.append(f"✅ {guild.name}: {len(synced)} komend w menu '/'")
        except discord.Forbidden:
            report.append(f"❌ {guild.name}: brak dostępu. Dodaj bota ponownie linkiem ze "
                          "scope `bot` i `applications.commands`.")
        except discord.HTTPException as e:
            report.append(f"❌ {guild.name}: {e}")
    print("\n".join(report))
    return "\n".join(report) or "Bot nie jest na żadnym serwerze."


@bot.event
async def on_ready():
    global _started
    print(f"[INFO] Zalogowano jako {bot.user}")
    if _started:
        return
    _started = True
    load_folder()
    await sync_commands()
    channel = bot.get_channel(VOICE_CHANNEL_ID)
    if channel is None:
        print("[ERROR] Nie znaleziono kanału głosowego. Sprawdź VOICE_CHANNEL_ID.")
        return
    try:
        vc = await connect_to(channel)
        await play_next(vc)
    except Exception as e:
        print(f"[ERROR] Nie udało się połączyć z kanałem głosowym: {e}")


@bot.event
async def on_voice_state_update(member, before, after):
    if bot.user and member.id == bot.user.id:
        if before.channel is None or after.channel is not None:
            return
        if state.intentional_disconnect:
            state.intentional_disconnect = False
            return
        await asyncio.sleep(1.5)
        try:
            await return_to_default_voice_channel(member.guild)
            print(f"[INFO] Bot wrócił na kanał głosowy {VOICE_CHANNEL_ID}.")
        except Exception as error:
            print(f"[ERROR] Nie udało się wrócić na domyślny kanał głosowy: {error}")
        return

    if (
        state.joined_by_id == member.id
        and state.joined_guild_id == member.guild.id
        and before.channel
        and before.channel.id == state.joined_channel_id
        and (after.channel is None or after.channel.id != state.joined_channel_id)
    ):
        try:
            await return_to_default_voice_channel(member.guild)
            print(f"[INFO] Użytkownik opuścił kanał; bot wrócił na kanał {VOICE_CHANNEL_ID}.")
        except Exception as error:
            print(f"[ERROR] Nie udało się wrócić na domyślny kanał głosowy: {error}")


@bot.event
async def on_message(message):
    await bot.process_commands(message)


@bot.event
async def on_command_error(ctx, error):
    if isinstance(error, commands.CommandNotFound):
        return
    if isinstance(error, commands.CheckFailure):
        await ctx.send("Nie masz uprawnień wymaganych do użycia tej komendy.")
    elif isinstance(error, commands.MissingRequiredArgument):
        await ctx.send("Brakuje wymaganego argumentu. Sprawdź wymagania komendy przez `/help`.")
    else:
        print(f"[ERROR] Błąd komendy: {error}")
        await ctx.send("Błąd komendy, sprawdź konsolę.")


# ========== COMMANDS ==========
@bot.hybrid_command(name="join", description="Dołącza do Twojego kanału głosowego.")
async def join(ctx):
    if ctx.guild is None or not ctx.author.voice or not ctx.author.voice.channel:
        return await ctx.send("Najpierw dołącz do kanału głosowego.")

    await ctx.defer()
    channel = ctx.author.voice.channel
    state.joined_by_id = ctx.author.id
    state.joined_guild_id = ctx.guild.id
    state.joined_channel_id = channel.id
    vc = await connect_to(channel)

    current_member = ctx.guild.get_member(ctx.author.id)
    if not current_member or not current_member.voice or current_member.voice.channel.id != channel.id:
        await return_to_default_voice_channel(ctx.guild)
        return await ctx.send("Opuściłeś kanał podczas dołączania. Bot wrócił na kanał domyślny.")

    if not state.halted and not (vc.is_playing() or vc.is_paused()):
        await play_next(vc, replay=state.current)
    await ctx.send(f"Dołączyłem do kanału **{channel.name}**. Gdy go opuścisz, wrócę na kanał <#{VOICE_CHANNEL_ID}>.")


@bot.hybrid_command(name="awansdegrad", description="Awansuje albo degraduje użytkownika przez zmianę roli.")
@app_commands.default_permissions(manage_roles=True)
@app_commands.describe(
    user="Osoba do awansowania albo degradacji.",
    action="Wybierz awans albo degradację.",
    role="Rola do nadania przy awansie lub zabrania przy degradacji.",
    reason="Powód zmiany roli.",
    channel="Kanał, na który wysłać informację o zmianie.",
)
@app_commands.choices(action=[
    app_commands.Choice(name="Awans", value="awans"),
    app_commands.Choice(name="Degradacja", value="degrad"),
])
@commands.has_permissions(manage_roles=True)
async def awansdegrad(
    ctx,
    user: discord.Member,
    action: str,
    role: discord.Role,
    channel: discord.TextChannel,
    *,
    reason: str,
):
    if ctx.guild is None:
        return await ctx.send("Tej komendy można użyć tylko na serwerze.")
    reason = reason.strip()
    if not reason:
        return await ctx.send("Powód zmiany roli nie może być pusty.")
    if len(reason) > 500:
        return await ctx.send("Powód zmiany roli nie może przekraczać 500 znaków.")
    if user.id == ctx.author.id:
        return await ctx.send("Nie możesz użyć tej komendy na sobie.")
    if user.id == ctx.guild.owner_id:
        return await ctx.send("Nie można zmieniać roli właściciela serwera.")
    if action not in {"awans", "degrad"}:
        return await ctx.send("Wybierz awans albo degradację.")

    moderator = await ctx.guild.fetch_member(ctx.author.id)
    bot_member = await ctx.guild.fetch_member(bot.user.id)
    if role.is_default() or role.managed:
        return await ctx.send("Wybierz zwykłą, niezarządzaną rolę.")
    if moderator.id != ctx.guild.owner_id and moderator.top_role <= role:
        return await ctx.send("Możesz zarządzać tylko rolą niższą od swojej najwyższej roli.")
    if not bot_member.guild_permissions.manage_roles or bot_member.top_role <= role:
        return await ctx.send("Bot potrzebuje uprawnienia Zarządzanie rolami, a jego najwyższa rola musi być wyżej niż wybrana rola.")
    if moderator.id != ctx.guild.owner_id and moderator.top_role <= user.top_role:
        return await ctx.send("Możesz zmieniać role tylko osobom z niższą rolą niż Twoja.")
    if bot_member.top_role <= user.top_role:
        return await ctx.send("Przenieś najwyższą rolę bota wyżej niż najwyższa rola tej osoby.")
    if not channel.permissions_for(bot_member).view_channel or not channel.permissions_for(bot_member).send_messages or not channel.permissions_for(bot_member).embed_links:
        return await ctx.send(f"Bot potrzebuje uprawnień Wyświetlanie kanału, Wysyłanie wiadomości i Osadzanie linków na {channel}.")

    should_add_role = action == "awans"
    if should_add_role:
        await user.add_roles(role, reason=reason)
    else:
        await user.remove_roles(role, reason=reason)

    action_text = "nadano" if should_add_role else "zabrano"
    embed = discord.Embed(
        title="Awans" if should_add_role else "Degradacja",
        color=discord.Color.green() if should_add_role else discord.Color.red(),
        timestamp=discord.utils.utcnow(),
    )
    embed.add_field(name="Użytkownik", value=f"{user.mention} ({user})", inline=False)
    embed.add_field(name="Rola", value=f"{action_text} {role.mention}", inline=False)
    embed.add_field(name="Powód", value=reason[:500], inline=False)
    embed.add_field(name="Wykonał", value=f"{ctx.author.mention} ({ctx.author})", inline=False)
    await channel.send(embed=embed, allowed_mentions=discord.AllowedMentions.none())
    await ctx.send(f"{'Awansowano' if should_add_role else 'Degradowano'} {user.mention}; szczegóły wysłano na {channel}.",
                   allowed_mentions=discord.AllowedMentions.none())


@bot.hybrid_command(name="play", description="Wybiera utwór z folderu muzyki.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def play(ctx):
    """Opens a picker for tracks in the configured music folders."""
    if ctx.guild is None:
        return await ctx.send("Tej komendy można użyć tylko na serwerze.")
    track_paths = get_music_files()
    if not track_paths:
        folders = ", ".join(f"`{folder}`" for folder in MUSIC_FOLDERS)
        content = f"Nie znaleziono plików muzycznych w folderach {folders}."
        if ctx.interaction:
            return await ctx.send(content, ephemeral=True)
        return await ctx.send(content)

    picker = MusicTrackPicker(ctx.author.id, track_paths)
    message_options = {"embed": picker.create_embed(), "view": picker}
    if ctx.interaction:
        message_options["ephemeral"] = True
    picker.prompt_message = await ctx.send(**message_options)


@bot.hybrid_command(name="stop", description="Zatrzymuje muzykę i czyści kolejkę.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def stop(ctx):
    state.halted = True
    state.queue.clear()
    state.current = None
    if ctx.guild.voice_client:
        ctx.guild.voice_client.stop()
    await ctx.send("Zatrzymano.")


@bot.hybrid_command(name="restart", description="Łączy bota z kanałem od nowa.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def restart(ctx):
    await ctx.defer()
    if ctx.guild.voice_client:
        mark_intentional_disconnect()
        await ctx.guild.voice_client.disconnect(force=True)
    await asyncio.sleep(2)
    channel = bot.get_channel(VOICE_CHANNEL_ID)
    if channel is None:
        return await ctx.send("Nie znaleziono kanału głosowego.")
    state.halted = False
    vc = await connect_to(channel)
    state.intentional_disconnect = False
    await play_next(vc)
    await ctx.send("Zrestartowano.")


@bot.hybrid_command(name="skip", description="Pomija aktualny utwór.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def skip(ctx):
    if ctx.guild is None:
        return await ctx.send("Tej komendy można użyć tylko na serwerze.")
    vc = ctx.guild.voice_client
    if not vc or not (vc.is_playing() or vc.is_paused()) or state.current is None:
        return await ctx.send("Nic nie gra.")
    if state.skipping:
        return await ctx.send("Pominięcie aktualnego utworu jest już w toku.")

    state.skipping = True
    playback_done = state.playback_done
    vc.stop()
    try:
        await asyncio.wait_for(playback_done.wait(), timeout=10)
    except asyncio.TimeoutError:
        return await ctx.send("Nie udało się potwierdzić pominięcia. Sprawdź połączenie głosowe i logi bota.")
    await ctx.send("Pominięto.")


@bot.hybrid_command(name="loop", description="Włącza lub wyłącza powtarzanie utworu.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def loop_one(ctx):
    """Repeats the current track. Run again to turn off."""
    state.loop = "off" if state.loop == "one" else "one"
    await ctx.send("Loop utworu: **włączony**" if state.loop == "one" else "Loop utworu: **wyłączony**")


@bot.hybrid_command(name="all-loop", description="Włącza lub wyłącza powtarzanie folderu.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def loop_all(ctx):
    """Repeats the whole folder. Run again to turn off."""
    state.loop = "off" if state.loop == "all" else "all"
    await ctx.send("Loop folderu: **włączony**" if state.loop == "all" else "Loop folderu: **wyłączony**")


@bot.hybrid_command(name="volume", aliases=["vol", "glosnosc"], description="Ustawia głośność: 1 = 100%, maksymalnie 2.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def volume(ctx, value: float = None):
    """Volume from 0.0 to 2.0 (1.0 = 100%)."""
    if value is None:
        return await ctx.send(f"Aktualna głośność: **{state.volume * 100:.0f}%**")
    state.volume = max(0.0, min(2.0, value))
    vc = ctx.guild.voice_client
    if vc and vc.source:
        vc.source.volume = state.volume
    await ctx.send(f"Głośność ustawiona na **{state.volume * 100:.0f}%**")


@bot.hybrid_command(name="now", description="Pokazuje, co teraz gra.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def now(ctx):
    lines = []
    if state.current:
        lines.append(f"Teraz: **{state.current.title}**")
    upcoming = [t.title for t in state.queue]
    upcoming += [os.path.basename(p) for p in state.folder[state.folder_index:state.folder_index + 5]]
    if upcoming:
        lines.append("Następne: " + ", ".join(upcoming[:5]))
    await ctx.send("\n".join(lines) or "Nic nie gra.")


@bot.hybrid_command(name="non-tem-reset", description="Resetuje ustawienia i kolejkę.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def reset_all(ctx):
    """Resets volume, loop and queue, and reloads the folder."""
    await ctx.defer()
    vc = ctx.guild.voice_client
    state.reset()
    load_folder()
    if vc and (vc.is_playing() or vc.is_paused()):
        vc.stop()          # the end callback starts the first folder track
    elif vc:
        await play_next(vc)
    await ctx.send("Zresetowano wszystkie ustawienia.")


@bot.hybrid_command(name="tone", description="Testowy dźwięk przez 5 sekund.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def tone(ctx):
    """Plays a 5 second test beep to check audio output."""
    vc = ctx.guild.voice_client
    if vc is None:
        return await ctx.send("Bot nie jest na kanale głosowym. Najpierw `!play`.")
    await ctx.send("Odtwarzam 5-sekundowy ton testowy.")
    await play_tone(vc)


@bot.hybrid_command(name="eq", description="Equalizer i efekty: bass boost, nightcore i inne.")
@app_commands.default_permissions(administrator=True)
@ADMIN
@app_commands.choices(preset=[app_commands.Choice(name=v[0], value=k) for k, v in EFFECTS.items()])
async def eq(ctx, preset: str = None):
    """Sound effects."""
    if preset is None:
        return await ctx.send(f"Teraz: **{state.effect}**. Dostępne: {', '.join(EFFECTS)}")
    preset = preset.lower()
    if preset not in EFFECTS:
        return await ctx.send(f"Nie ma takiego efektu. Dostępne: {', '.join(EFFECTS)}")
    await ctx.defer()
    state.effect = preset
    if preset == "off":
        state.bass = 0
    apply_effects(ctx.guild.voice_client)
    await ctx.send(f"Efekt: **{EFFECTS[preset][0]}**")


@bot.hybrid_command(name="bass", description="Siła basu od 0 do 20.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def bass(ctx, level: int):
    """Extra bass."""
    await ctx.defer()
    state.bass = max(0, min(20, level))
    apply_effects(ctx.guild.voice_client)
    await ctx.send(f"Bas: **{state.bass}** / 20")


@bot.hybrid_command(name="pause", description="Wstrzymuje muzykę.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def pause(ctx):
    vc = ctx.guild.voice_client
    if vc and vc.is_playing():
        vc.pause()
        await ctx.send("Pauza.")
    else:
        await ctx.send("Nic nie gra.")


@bot.hybrid_command(name="resume", description="Wznawia muzykę po pauzie.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def resume(ctx):
    vc = ctx.guild.voice_client
    if vc and vc.is_paused():
        vc.resume()
        await ctx.send("Wznowiono.")
    else:
        await ctx.send("Nic nie jest wstrzymane.")


@bot.hybrid_command(name="shuffle", description="Miesza kolejkę i folder.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def shuffle(ctx):
    random.shuffle(state.queue)
    random.shuffle(state.folder)
    await ctx.send("Wymieszano.")


@bot.hybrid_command(name="clear", description="Czyści kolejkę.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def clear(ctx):
    count = len(state.queue)
    state.queue.clear()
    await ctx.send(f"Usunięto z kolejki: {count}.")


@bot.hybrid_command(name="leave", description="Bot wychodzi z kanału.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def leave(ctx):
    state.halted = True
    state.queue.clear()
    state.current = None
    if ctx.guild.voice_client:
        mark_intentional_disconnect()
        await ctx.guild.voice_client.disconnect(force=True)
    await ctx.send("Wyszedłem z kanału.")


@bot.hybrid_command(name="help", description="Lista wszystkich komend.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def help_command(ctx):
    lines = [f"`/{c.name}` {c.description}" for c in sorted(bot.commands, key=lambda c: c.name)
             if c.description]
    await ctx.send("\n".join(lines))


@bot.command(name="sync")
@ADMIN
async def sync(ctx):
    """Adds the commands to the "/" menu again. Only as !sync."""
    await ctx.send(await sync_commands())


def _pkg(name):
    try:
        return importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        return None


@bot.hybrid_command(name="diag", description="Sprawdza, dlaczego nie słychać muzyki.")
@app_commands.default_permissions(administrator=True)
@ADMIN
async def diag(ctx):
    """Checks the whole setup and reports problems."""
    await ctx.defer()
    rows = []

    def add(level, msg):
        rows.append((level, msg))

    # Environment
    add("INFO", f"Python {sys.version.split()[0]}")
    if sys.version_info >= (3, 14):
        add("WARN", "Python 3.14: voice libraries may be unstable. Use 3.12 or 3.13.")
    for name, required in (("discord.py", True), ("davey", True), ("PyNaCl", True)):
        v = _pkg(name)
        if v:
            if name == "davey" and not v.startswith("0.1."):
                add("FAIL", f"davey {v}: bot is silent with this version. Run: python -m pip install davey==0.1.7")
            else:
                add("OK", f"{name} {v}")
        else:
            add("FAIL" if required else "WARN", f"{name}: MISSING")
    ff = shutil.which("ffmpeg")
    add("OK" if ff else "FAIL", f"ffmpeg: {'found' if ff else 'MISSING from PATH'}")

    # Config
    add("OK" if TOKEN else "FAIL", "DISCORD_TOKEN is set")
    add("OK" if bot.intents.message_content else "FAIL", "Message Content intent enabled in code")
    if DEFAULT_TRACK:
        add("OK" if default_path else "FAIL",
            f"DEFAULT_TRACK '{DEFAULT_TRACK}': {'found' if default_path else 'NOT FOUND in the music folders'}")
    else:
        add("WARN", "DEFAULT_TRACK not set in .env")

    # Music files
    files = get_music_files()
    add("OK" if files else "FAIL", f"Audio files in music folders: {len(files)}")

    # Bot state
    add("OK" if state.volume > 0 else "FAIL", f"Bot volume: {state.volume * 100:.0f}%")
    add("INFO", f"loop={state.loop}, halted={state.halted}, queue={len(state.queue)}, "
                f"now={state.current.title if state.current else 'nothing'}")

    # Permissions and server state
    channel = ctx.guild.get_channel(VOICE_CHANNEL_ID)
    if channel is None:
        add("FAIL", "Voice channel from VOICE_CHANNEL_ID not found")
    else:
        perms = channel.permissions_for(ctx.guild.me)
        add("OK" if perms.connect else "FAIL", "Permission: Connect")
        add("OK" if perms.speak else "FAIL", "Permission: Speak")
        me_voice = ctx.guild.me.voice
        if me_voice:
            add("FAIL" if me_voice.mute else "OK",
                "Bot is SERVER-MUTED" if me_voice.mute else "Bot is not server-muted")
            add("WARN" if me_voice.deaf else "OK",
                "Bot is server-deafened" if me_voice.deaf else "Bot is not server-deafened")
        else:
            add("INFO", "Bot is not in a voice channel")

    # Live voice connection
    vc = ctx.guild.voice_client
    if vc is None:
        add("WARN", "Not connected to voice. Run !play")
    else:
        add("OK" if vc.is_connected() else "FAIL", f"Voice connected to: {vc.channel.name}")
        add("INFO", f"is_playing={vc.is_playing()}, is_paused={vc.is_paused()}")
        add("INFO", f"Source: {type(vc.source).__name__ if vc.source else 'None'}")
        if vc.source and hasattr(vc.source, "volume"):
            add("INFO", f"Source volume: {vc.source.volume}")
        if state.current and not (vc.is_playing() or vc.is_paused()):
            add("WARN", "State says a track is current but nothing is playing")

    lines = []
    for level, msg in rows:
        print(f"[DIAG {level}] {msg}")
        lines.append(f"[{level}] {msg}")

    report = "\n".join(lines)
    while report:
        chunk, report = report[:1900], report[1900:]
        await ctx.send(f"```\n{chunk}\n```")


if __name__ == "__main__":
    bot.run(TOKEN)