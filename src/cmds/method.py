from pyodide.http import pyfetch

from cmds.convert import _call_audio, _edit_original, _ephemeral, _message_audio

MAX_BYTES = 10 * 1024 * 1024


def _ext_from_bytes(data):
    """Work out the file type from the first bytes (no header needed)."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "wav"
    if data[:4] == b"OggS":
        return "ogg"
    if data[:4] == b"fLaC":
        return "flac"
    if data[:3] == b"ID3" or (len(data) > 1 and data[0] == 0xFF and data[1] & 0xE0 == 0xE0):
        return "mp3"
    return "bin"


async def _work_loud(interaction, env, attachment):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        # The audio Worker returns the same format it was given
        out, _ = await _call_audio(env, "/loud", src)
        ext = _ext_from_bytes(out)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Result is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction,
            f"Applied **method loud** to `{attachment["filename"]}`",
            out,
            f"{base}_loud.{ext}",
        )

    except Exception as exc:
        print(f"[method loud] error: {exc}")
        await _edit_original(interaction, f"Failed: `{exc}`")


async def _loud(interaction, sub, env, ctx):
    att_id = None
    for opt in sub.get("options", []):
        if opt["name"] == "audio":
            att_id = opt["value"]

    data = interaction.get("data") or {}
    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work_loud(interaction, env, attachment))
    return {"type": 5}


SUBCOMMANDS = {
    "loud": _loud,
}


async def run(interaction, env, ctx):
    options = (interaction.get("data") or {}).get("options") or []

    if not options:
        return _ephemeral("Pick a method.")

    sub = options[0]
    handler = SUBCOMMANDS.get(sub["name"])

    if handler is None:
        return _ephemeral(f"Unknown method `{sub['name']}`.")

    return await handler(interaction, sub, env, ctx)


# --- right-click (Apps) command: "Method loud" ---

async def run_message(interaction, env, ctx):
    attachment = _message_audio(interaction)

    if not attachment:
        return _ephemeral("That message doesn't have an audio file.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work_loud(interaction, env, attachment))

    return {"type": 5}
