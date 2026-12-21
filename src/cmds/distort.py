from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
)
from cmds.method import _ext_from_bytes


async def _work(interaction, env, attachment, amount):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        out, _ = await _call_audio(env, f"/distort?amount={amount}", src)
        ext = _ext_from_bytes(out)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Distorted file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction, f"Distorted by **{amount}**", out, f"{base}_distort.{ext}"
        )

    except Exception as exc:
        print(f"[distort] error: {exc}")
        await _edit_original(interaction, f"Distort failed: `{exc}`")


# --- /distort audio:<file> amount:<0..1> ---
#
# Blends the audio toward random noise: 0 is untouched, 1 is straight static.

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    amount = _get_option(interaction, "amount")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if amount is None:
        return _ephemeral("Set `amount` (0 to 1).")

    if not 0 <= amount <= 1:
        return _ephemeral("`amount` must be between 0 and 1.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, amount))

    return {"type": 5}  # deferred "thinking..." response
