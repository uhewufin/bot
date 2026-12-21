from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
)
from cmds.method import _ext_from_bytes


def _fmt_num(n):
    return str(int(n)) if float(n).is_integer() else str(n)


async def _work(interaction, env, attachment, speed, pitch):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        out, _ = await _call_audio(env, f"/adjust?speed={speed}&pitch={pitch}", src)
        ext = _ext_from_bytes(out)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Adjusted file is too big to upload to Discord."
            )
            return

        bits = []
        if speed != 1:
            bits.append(f"speed **{_fmt_num(speed)}**")
        if pitch != 0:
            bits.append(f"pitch **{_fmt_num(pitch)}**")
        summary = " and ".join(bits) if bits else "no change"

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction, f"Adjusted {summary}", out, f"{base}_adjusted.{ext}"
        )

    except Exception as exc:
        print(f"[adjust] error: {exc}")
        await _edit_original(interaction, f"Adjust failed: `{exc}`")


# --- /adjust audio:<file> speed:<number> pitch:<number> ---
#
# speed: 2 -> 2x faster, -2 -> 2x slower (reciprocal of 2). Changes duration
# and raises/lowers pitch, like playing a tape faster or slower.
# pitch: 2 -> up 12 semitones (an octave), -2 -> down 12 semitones. Keeps the
# original duration; only the tone changes.

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    speed = _get_option(interaction, "speed")
    pitch = _get_option(interaction, "pitch")

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if speed is None and pitch is None:
        return _ephemeral("Set `speed` and/or `pitch`.")

    speed = 1 if speed is None else speed
    pitch = 0 if pitch is None else pitch

    if speed == 0:
        return _ephemeral("`speed` can't be 0.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, speed, pitch))

    return {"type": 5}  # deferred "thinking..." response
