from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
)
from cmds.method import _ext_from_bytes


async def _work(interaction, env, attachment, db, clipping):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        flag = "1" if clipping else "0"
        out, _ = await _call_audio(env, f"/amplify?db={db}&clipping={flag}", src)
        ext = _ext_from_bytes(out)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Amplified file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction, f"Amplified by **{db} dB**", out, f"{base}_amp.{ext}"
        )

    except Exception as exc:
        print(f"[amplify] error: {exc}")
        await _edit_original(interaction, f"Amplify failed: `{exc}`")


# --- /amplify audio:<file> db:<number> clipping:<bool> ---
#
# clipping (default off), like Audacity's "Allow clipping": off auto-limits
# the gain so the peak lands at exactly 0 dBFS instead of clipping; on
# applies the dB amount exactly, clipping is possible. ogg/wav can hold a
# signal past 0 dBFS without clipping it, so they're exempt from the
# auto-limiter either way.

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    db = _get_option(interaction, "db")
    clipping = _get_option(interaction, "clipping")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if db is None:
        return _ephemeral("Set `db`.")

    clipping = bool(clipping)

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, db, clipping))

    return {"type": 5}  # deferred "thinking..." response
