import json

from js import Blob, FormData
from pyodide.ffi import to_js
from pyodide.http import pyfetch

FORMATS = {"ogg", "mp3", "wav"}
MAX_BYTES = 10 * 1024 * 1024  # Discord upload limit for bots without boosts


def _ephemeral(text):
    return {"type": 4, "data": {"content": text, "flags": 64}}


def _get_option(interaction, name):
    for opt in (interaction.get("data") or {}).get("options", []):
        if opt["name"] == name:
            return opt["value"]
    return None


async def _call_audio(env, path, data):
    """POST raw audio bytes to the audio Worker. Returns (bytes, format)."""
    resp = await env.AUDIO.fetch(
        f"https://audio{path}",
        method="POST",
        body=to_js(data),
    )

    if resp.status != 200:
        if hasattr(resp, "text"):
            msg = await resp.text()
        else:
            msg = await resp.string()
        raise RuntimeError(msg)

    body = await (resp.bytes() if hasattr(resp, "bytes") else resp.arrayBuffer())
    if hasattr(body, "to_py"):
        body = body.to_py()

    return bytes(body), resp.headers.get("X-Format")


async def _edit_original(interaction, content, file_bytes=None, filename=None):
    url = (
        f"https://discord.com/api/v10/webhooks/"
        f"{interaction['application_id']}/{interaction['token']}"
        f"/messages/@original"
    )

    if file_bytes is None:
        await pyfetch(
            url,
            method="PATCH",
            headers={"Content-Type": "application/json"},
            body=json.dumps({"content": content}),
        )
        return

    form = FormData.new()
    form.append("payload_json", json.dumps({"content": content}))
    blob = Blob.new(to_js([to_js(file_bytes)]))
    form.append("files[0]", blob, filename)

    await pyfetch(url, method="PATCH", body=form)


async def _work(interaction, env, attachment, fmt):
    try:
        src = await (await pyfetch(attachment["url"])).bytes()
        out, _ = await _call_audio(env, f"/convert?to={fmt}", src)

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Converted file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction, f"Converted to **{fmt}**", out, f"{base}.{fmt}"
        )

    except Exception as exc:
        print(f"[convert] error: {exc}")
        await _edit_original(interaction, f"Conversion failed: `{exc}`")


async def run(interaction, env, ctx):
    data = interaction.get("data") or {}

    att_id = _get_option(interaction, "audio")
    fmt = (_get_option(interaction, "format") or "").lower()

    attachment = (data.get("resolved") or {}).get("attachments", {}).get(att_id)

    if not attachment:
        return _ephemeral("Attach an audio file.")

    if fmt not in FORMATS:
        return _ephemeral("Format must be ogg, mp3 or wav.")

    if attachment.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    ctx.waitUntil(_work(interaction, env, attachment, fmt))

    return {"type": 5}  # deferred "thinking..." response
