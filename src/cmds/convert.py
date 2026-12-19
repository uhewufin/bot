import json

from js import Blob, FormData
from pyodide.ffi import to_js
from pyodide.http import pyfetch

FORMATS = {"ogg", "mp3", "wav"}
MAX_BYTES = 10 * 1024 * 1024  # Discord upload limit for bots without boosts


def _get_option(interaction, name):
    for opt in (interaction.get("data") or {}).get("options", []):
        if opt["name"] == name:
            return opt["value"]
    return None


async def _convert(src_url, fmt, env):
    job = {
        "tasks": {
            "import": {"operation": "import/url", "url": src_url},
            "convert": {
                "operation": "convert",
                "input": "import",
                "output_format": fmt,
            },
            "export": {"operation": "export/url", "input": "convert"},
        }
    }

    # sync endpoint waits until the job finishes
    resp = await pyfetch(
        "https://sync.api.cloudconvert.com/v2/jobs",
        method="POST",
        headers={
            "Authorization": f"Bearer {env.CLOUDCONVERT_KEY}",
            "Content-Type": "application/json",
        },
        body=json.dumps(job),
    )
    data = await resp.json()

    tasks = (data.get("data") or {}).get("tasks") or []
    for t in tasks:
        if t.get("status") == "error":
            raise RuntimeError(t.get("message") or "conversion failed")

    for t in tasks:
        if t.get("operation") == "export/url" and t.get("result"):
            return t["result"]["files"][0]["url"]

    raise RuntimeError("CloudConvert returned no output file")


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
        out_url = await _convert(attachment["url"], fmt, env)

        out = await pyfetch(out_url)
        out_bytes = await out.bytes()

        if len(out_bytes) > MAX_BYTES:
            await _edit_original(
                interaction, "Converted file is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction,
            f"Converted to **{fmt}**",
            out_bytes,
            f"{base}.{fmt}",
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
        return {"type": 4, "data": {"content": "Attach an audio file.", "flags": 64}}

    if fmt not in FORMATS:
        return {"type": 4, "data": {"content": "Format must be ogg, mp3 or wav.", "flags": 64}}

    if attachment.get("size", 0) > MAX_BYTES:
        return {"type": 4, "data": {"content": "That file is too large (10 MB max).", "flags": 64}}

    ctx.waitUntil(_work(interaction, env, attachment, fmt))

    return {"type": 5}  # deferred "thinking..." response
