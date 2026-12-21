from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
)
from cmds.method import _ext_from_bytes

PARTS = {"middle", "left", "right"}


def _parse_timestamp(raw):
    """'90' -> 90.0, '1:30' -> 90.0, '1:02:03' -> 3723.0."""
    raw = raw.strip()
    pieces = raw.split(":")

    if not raw or len(pieces) > 3:
        raise ValueError(raw)

    try:
        pieces = [float(p) for p in pieces]
    except ValueError:
        raise ValueError(raw)

    seconds = 0.0
    for p in pieces:
        seconds = seconds * 60 + p

    if seconds < 0:
        raise ValueError(raw)

    return seconds


async def _work(interaction, env, attachment, start, end, part):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()

        query = f"part={part}"
        if start is not None:
            query += f"&start={start}"
        if end is not None:
            query += f"&end={end}"

        out, _ = await _call_audio(env, f"/cut?{query}", src)
        ext = _ext_from_bytes(out)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Cut file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction, f"Cut the **{part}** part", out, f"{base}_cut.{ext}"
        )

    except Exception as exc:
        print(f"[cut] error: {exc}")
        await _edit_original(interaction, f"Cut failed: `{exc}`")


# --- /cut audio:<file> start:<timestamp> end:<timestamp> part:<middle|left|right> ---
#
# start/end are optional timestamps like "90", "1:30" or "1:02:03".
# part picks which side of the two cut points to keep:
#   middle (default) -> between start and end
#   left             -> between 0 and start
#   right            -> between end and the end of the audio

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    raw_start = _get_option(interaction, "start")
    raw_end = _get_option(interaction, "end")
    part = _get_option(interaction, "part") or "middle"

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if part not in PARTS:
        return _ephemeral("`part` must be middle, left or right.")

    try:
        start = None if raw_start is None else _parse_timestamp(raw_start)
    except ValueError:
        return _ephemeral(f"Bad `start` timestamp: `{raw_start}`.")

    try:
        end = None if raw_end is None else _parse_timestamp(raw_end)
    except ValueError:
        return _ephemeral(f"Bad `end` timestamp: `{raw_end}`.")

    if part == "left" and start is None:
        return _ephemeral("Set `start` to cut the left part (0 to `start`).")

    if part == "right" and end is None:
        return _ephemeral("Set `end` to cut the right part (`end` to the end).")

    if part == "middle" and start is None and end is None:
        return _ephemeral("Set `start` and/or `end`.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, start, end, part))

    return {"type": 5}  # deferred "thinking..." response
