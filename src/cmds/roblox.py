import json

from js import Blob, FormData
from pyodide.ffi import to_js
from pyodide.http import pyfetch

from cmds.convert import _call_audio, _ephemeral, _get_option

MAX_BYTES = 10 * 1024 * 1024  # Discord upload limit for bots without boosts
DEFAULT_QUALITY = 0.5  # same scale as ffmpeg's -q:a: -1 (worst) to 10 (best)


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
    """Split the audio Worker's reply: [u32 json length][json][ogg][png]."""
    head_len = int.from_bytes(blob[:4], "big")
    meta = json.loads(blob[4 : 4 + head_len].decode("utf-8"))

    start = 4 + head_len
    ogg = blob[start : start + meta["oggLen"]]
    png = blob[start + meta["oggLen"] : start + meta["oggLen"] + meta["pngLen"]]
    return meta, ogg, png


async def _stage(name, call):
    """Tag errors with the stage that failed so the Discord reply says which."""
    try:
        return await call
    except Exception as exc:
        raise RuntimeError(f"{name} failed: {exc}") from exc


def _fmt(value, unit):
    return "n/a" if value is None else f"{value:.1f} {unit}"


async def _work(interaction, env, attachment, quality):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        # Separate Worker calls so each gets its own CPU budget
        pass1, _ = await _stage(
            "pass 1", _call_audio(env, f"/roblox/pass?quality={quality}&first=1", src)
        )
        pass2, _ = await _stage(
            "pass 2", _call_audio(env, f"/roblox/pass?quality={quality}", pass1)
        )
        raw, _ = await _stage("analysis", _call_audio(env, "/roblox/analyze", pass2))
        meta, ogg, png = _unframe(raw)

        if len(ogg) + len(png) > MAX_BYTES:
            await _edit_original(
                interaction, "Result is too big to upload to Discord."
            )
            return

        duration = meta["duration"]
        minutes = int(duration // 60)
        seconds = int(duration % 60)

        base = attachment["filename"].rsplit(".", 1)[0]
        content = (
            f"processed `{attachment['filename']}`\n"
            f"duration: {minutes}:{seconds:02d}\n"
            f"bitrate: {meta['bitrate']} kbps\n"
            f"sample rate: {meta['sampleRate']}hz\n"
            f"integrated: {_fmt(meta['lufs'], 'LUFS')}\n"
            f"peak: {_fmt(meta['peak'], 'dBFS')}"
        )

        await _edit_original(
            interaction,
            content,
            [("waveform.png", png), (f"{base}.ogg", ogg)],
        )

    except Exception as exc:
        print(f"[roblox] error: {exc}")
        await _edit_original(interaction, f"Error processing file: `{exc}`")


async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "file")
    quality = _get_option(interaction, "quality")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    quality = DEFAULT_QUALITY if quality is None else max(-1.0, min(10.0, float(quality)))

    ctx.waitUntil(_work(interaction, env, attachment, quality))

    return {"type": 5}  # deferred "thinking..." response
