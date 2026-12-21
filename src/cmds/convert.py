import json

from js import Blob, FormData
from pyodide.ffi import to_js
from pyodide.http import pyfetch

FORMATS = {"ogg", "mp3", "wav"}
FORMAT_ORDER = ("mp3", "ogg", "wav")  # button order for the right-click menu
AUDIO_EXTS = {"mp3", "ogg", "wav", "flac"}
MAX_BYTES = 10 * 1024 * 1024  # Discord upload limit for bots without boosts


def _ephemeral(text):
    return {"type": 4, "data": {"content": text, "flags": 64}}


def _get_option(interaction, name):
    for opt in (interaction.get("data") or {}).get("options", []):
        if opt["name"] == name:
            return opt["value"]
    return None


def _message_audio(interaction):
    """First audio attachment on the message a right-click command was used on."""
    data = interaction.get("data") or {}
    message = (data.get("resolved") or {}).get("messages", {}).get(data.get("target_id")) or {}

    for att in message.get("attachments") or []:
        ext = (att.get("filename") or "").rsplit(".", 1)[-1].lower()
        if (att.get("content_type") or "").startswith("audio/") or ext in AUDIO_EXTS:
            return att

    return None


def _prompt(att, text, *buttons):
    """Ephemeral reply that remembers the audio in an embed, so the button or
    modal that comes next can find it again (the bot keeps no state)."""
    return {
        "type": 4,
        "data": {
            "flags": 64,
            "embeds": [{"title": att["filename"][:256], "url": att["url"], "description": text}],
            "components": [
                {
                    "type": 1,
                    "components": [
                        {"type": 2, "style": 1, "custom_id": cid, "label": label}
                        for cid, label in buttons
                    ],
                }
            ],
        },
    }


def _prompt_audio(interaction):
    """Read the audio back from the embed on the message a button/modal came from."""
    embeds = (interaction.get("message") or {}).get("embeds") or []
    if not embeds or not embeds[0].get("url"):
        return None
    return {"url": embeds[0]["url"], "filename": embeds[0].get("title") or "audio"}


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


# --- right-click (Apps) command: "Convert" ---

async def run_message(interaction, env, ctx):
    att = _message_audio(interaction)

    if not att:
        return _ephemeral("That message doesn't have an audio file.")

    if att.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    return _prompt(
        att,
        "Convert to:",
        *[(f"convert:{fmt}", fmt.upper()) for fmt in FORMAT_ORDER],
    )


async def handle_component(interaction, env, ctx):
    custom_id = (interaction.get("data") or {}).get("custom_id") or ""
    fmt = custom_id.partition(":")[2]

    if fmt not in FORMATS:
        return _ephemeral("Format must be ogg, mp3 or wav.")

    att = _prompt_audio(interaction)

    if not att:
        return _ephemeral("Couldn't find the audio. Use Convert on the message again.")

    ctx.waitUntil(_work(interaction, env, att, fmt))

    return {"type": 5}  # public "thinking..." reply, filled in by _work
