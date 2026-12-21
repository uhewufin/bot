from pyodide.http import pyfetch

from cmds.convert import (
    MAX_BYTES,
    _call_audio,
    _edit_original,
    _ephemeral,
    _get_option,
    _message_audio,
    _prompt,
    _prompt_audio,
)
from cmds.method import _ext_from_bytes


def _frame(blobs):
    """Pack files for the audio Worker: [u32 count] then [u32 length][bytes] each."""
    out = bytearray(len(blobs).to_bytes(4, "big"))
    for blob in blobs:
        out += len(blob).to_bytes(4, "big")
        out += blob
    return bytes(out)


async def _work(interaction, env, pre, main, post):
    """pre and post may be None. main is the audio in the middle."""
    try:
        files = [f for f in (pre, main, post) if f]
        main_idx = 1 if pre else 0  # position of the main audio in play order

        blobs = []
        for f in files:
            blobs.append(await (await pyfetch(f["url"])).bytes())

        out, _ = await _call_audio(env, f"/merge?main={main_idx}", _frame(blobs))

        if len(out) > MAX_BYTES:
            await _edit_original(
                interaction, "Merged file is too big to upload to Discord."
            )
            return

        base = main["filename"].rsplit(".", 1)[0]
        names = " → ".join(f"`{f['filename']}`" for f in files)

        await _edit_original(
            interaction,
            f"Merged {names}",
            out,
            f"{base}_merged.{_ext_from_bytes(out)}",
        )

    except Exception as exc:
        print(f"[merge] error: {exc}")
        await _edit_original(interaction, f"Merge failed: `{exc}`")


def _problem(files):
    """Return a message for the first unusable file, or None if all are fine."""
    for f in files:
        if f and f.get("size", 0) > MAX_BYTES:
            return f"`{f['filename']}` is too large (10 MB max)."
    return None


# --- /merge audio:<file> pre:<file> post:<file> ---

async def run(interaction, env, ctx):
    data = interaction.get("data") or {}
    attachments = (data.get("resolved") or {}).get("attachments", {})

    main = attachments.get(_get_option(interaction, "audio"))
    pre = attachments.get(_get_option(interaction, "pre"))
    post = attachments.get(_get_option(interaction, "post"))

    if not main:
        return _ephemeral("Attach an audio file.")

    if not pre and not post:
        return _ephemeral("Add a `pre` and/or `post` audio to merge with.")

    problem = _problem([pre, main, post])
    if problem:
        return _ephemeral(problem)

    ctx.waitUntil(_work(interaction, env, pre, main, post))

    return {"type": 5}  # deferred "thinking..." response


# --- right-click (Apps) command: "Merge" ---
#
# Step 1: Merge on a message -> ephemeral reply with a button
# Step 2: button -> modal with two optional file pickers (pre, post)
# Step 3: modal submit -> merged file posted in the channel

async def run_message(interaction, env, ctx):
    att = _message_audio(interaction)

    if not att:
        return _ephemeral("That message doesn't have an audio file.")

    if att.get("size", 0) > MAX_BYTES:
        return _ephemeral("That file is too large (10 MB max).")

    return _prompt(
        att,
        "Add audio to play before and/or after this one.",
        ("merge:open", "Add pre / post audio"),
    )


def _picker(custom_id, label, description):
    return {
        "type": 18,  # label
        "label": label,
        "description": description,
        "component": {
            "type": 19,  # file upload
            "custom_id": custom_id,
            "min_values": 0,
            "max_values": 1,
            "required": False,
            "file_types": [".mp3", ".ogg", ".wav", ".flac"],
        },
    }


async def handle_component(interaction, env, ctx):
    custom_id = (interaction.get("data") or {}).get("custom_id") or ""

    if custom_id != "merge:open":
        return _ephemeral("Unknown merge action.")

    return {
        "type": 9,  # open a modal
        "data": {
            "custom_id": "merge:modal",
            "title": "Merge audio",
            "components": [
                _picker("pre", "Pre audio", "Plays first. Optional."),
                _picker("post", "Post audio", "Plays last. Optional."),
            ],
        },
    }


async def handle_modal(interaction, env, ctx):
    data = interaction.get("data") or {}
    attachments = (data.get("resolved") or {}).get("attachments", {})

    picked = {}
    for row in data.get("components") or []:
        comp = row.get("component") or row
        values = comp.get("values") or []
        if values:
            picked[comp.get("custom_id")] = attachments.get(values[0])

    pre = picked.get("pre")
    post = picked.get("post")

    main = _prompt_audio(interaction)
    if not main:
        return _ephemeral("Couldn't find the audio. Use Merge on the message again.")

    if not pre and not post:
        return _ephemeral("Pick a pre and/or post audio to merge with.")

    problem = _problem([pre, post])
    if problem:
        return _ephemeral(problem)

    ctx.waitUntil(_work(interaction, env, pre, main, post))

    return {"type": 5}  # public "thinking..." reply, filled in by _work
