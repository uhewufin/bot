import json

from js import Blob, FormData
from pyodide.ffi import to_js
from pyodide.http import pyfetch

from cmds.convert import _call_audio, _ephemeral, _get_option, _message_audio

MAX_BYTES = 10 * 1024 * 1024  # Discord upload limit for bots without boosts


async def _edit_original(interaction, content, files=None):
    """PATCH the deferred reply. files is a list of (filename, bytes)."""
    url = (
        f"https://discord.com/api/v10/webhooks/"
        f"{interaction['application_id']}/{interaction['token']}"
        f"/messages/@original"
    )

    if not files:
        await pyfetch(
            url,
            method="PATCH",
            headers={"Content-Type": "application/json"},
            body=json.dumps({"content": content}),
        )
        return

    form = FormData.new()
    form.append("payload_json", json.dumps({"content": content}))
    for i, (name, data) in enumerate(files):
        blob = Blob.new(to_js([to_js(data)]))
        form.append(f"files[{i}]", blob, name)

    await pyfetch(url, method="PATCH", body=form)


def _unframe(blob):
    """Split the audio Worker's reply: [u32 json length][json][wav][png]."""
    head_len = int.from_bytes(blob[:4], "big")
    meta = json.loads(blob[4 : 4 + head_len].decode("utf-8"))

    start = 4 + head_len
    audio = blob[start : start + meta["audioLen"]]
    png = blob[start + meta["audioLen"] : start + meta["audioLen"] + meta["pngLen"]]
    return meta, audio, png


def _fmt(value, unit):
    return "n/a" if value is None else f"{value:.1f} {unit}"


async def _work(interaction, env, attachment):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        # The audio Worker converts to 16-bit and analyzes the result
        raw, _ = await _call_audio(env, "/roblox", src)
        meta, wav, png = _unframe(raw)

        if len(wav) + len(png) > MAX_BYTES:
            await _edit_original(
                interaction, "Result is too big to upload to Discord."
            )
            return

        duration = meta["duration"]
        minutes = int(duration // 60)
        seconds = int(duration % 60)

        base = attachment["filename"].rsplit(".", 1)[0]
        content = (
            f"processed `{attachment['filename']}` (16-bit)\n"
            f"duration: {minutes}:{seconds:02d}\n"
            f"bitrate: {meta['bitrate']} kbps\n"
            f"sample rate: {meta['sampleRate']}hz\n"
            f"integrated: {_fmt(meta['lufs'], 'LUFS')}\n"
            f"peak: {_fmt(meta['peak'], 'dBFS')}"
        )

        await _edit_original(
            interaction,
            content,
            [("waveform.png", png), (f"{base}.wav", wav)],
        )

    except Exception as exc:
        print(f"[roblox] error: {exc}")
        await _edit_original(interaction, f"Error processing file: `{exc}`")


async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "file")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment))

    return {"type": 5}  # deferred "thinking..." response


# --- right-click (Apps) command: "Roblox" ---

async def run_message(interaction, env, ctx):
    attachment = _message_audio(interaction)

    if not attachment:
        return _ephemeral("That message doesn't have an audio file.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment))

    return {"type": 5}  # deferred "thinking..." response
