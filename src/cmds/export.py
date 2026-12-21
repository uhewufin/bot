from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
)


async def _work(interaction, env, attachment, hz, quality):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        out, _ = await _call_audio(env, f"/export?hz={hz}&quality={quality}", src)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Exported file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction,
            f"Exported at **{hz} Hz**, vorbis quality **{quality}**",
            out,
            f"{base}_export.ogg",
        )

    except Exception as exc:
        print(f"[export] error: {exc}")
        await _edit_original(interaction, f"Export failed: `{exc}`")


# --- /export audio:<file> hz:<number> quality:<number> ---
#
# Re-encodes as ogg vorbis at a chosen sample rate (hz) and vorbis quality
# (-1 to 10, Audacity's vorbis quality slider scale; higher is better/bigger).

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    hz = _get_option(interaction, "hz")
    quality = _get_option(interaction, "quality")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if hz is None:
        return _ephemeral("Set `hz`.")

    if hz <= 0:
        return _ephemeral("`hz` must be a positive number.")

    quality = 3 if quality is None else quality

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, hz, quality))

    return {"type": 5}  # deferred "thinking..." response
