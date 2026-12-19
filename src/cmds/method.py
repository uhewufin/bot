import array
import base64
import io
import json
import math
import wave

from pyodide.http import pyfetch

from cmds.convert import _edit_original

MAX_BYTES = 10 * 1024 * 1024
MAX_SAMPLES = 2_000_000  # total samples across channels (~22s of 44.1k stereo)

# Export settings (Audacity: 44100 Hz, OGG quality 1/10)
EXPORT_RATE = 44100
EXPORT_QUALITY = 1

# Wahwah params (from Audacity)
WAH_FREQ = 4.0
WAH_PHASE = 30.0
WAH_DEPTH = 100.0
WAH_RES = 10.0
WAH_OFFSET = 100.0
WAH_GAIN_DB = 30.0
AMP_DB = 20.0

LFO_SKIP = 30  # Audacity recomputes the LFO every 30 samples


def _wahwah(samples, sample_rate, phase_extra):
    lfoskip = WAH_FREQ * 2 * math.pi / sample_rate
    depth = WAH_DEPTH / 100.0
    freqofs = WAH_OFFSET / 100.0
    phase = WAH_PHASE * math.pi / 180.0 + phase_extra
    gain = 10 ** (WAH_GAIN_DB / 20.0)

    cos, sin, exp = math.cos, math.sin, math.exp
    pi = math.pi
    res2 = 2 * WAH_RES

    skip = 0
    xn1 = xn2 = yn1 = yn2 = 0.0
    b0 = b1 = b2 = a1 = a2 = 0.0  # already divided by a0

    out = [0.0] * len(samples)

    for i, x in enumerate(samples):
        c = skip
        skip += 1
        if c % LFO_SKIP == 0:
            f = (1 + cos(skip * lfoskip + phase)) / 2
            f = f * depth * (1 - freqofs) + freqofs
            f = exp((f - 1) * 6)
            omega = pi * f
            sn = sin(omega)
            cs = cos(omega)
            alpha = sn / res2
            a0 = 1 + alpha
            b0 = (1 - cs) / 2 / a0
            b1 = (1 - cs) / a0
            b2 = b0
            a1 = -2 * cs / a0
            a2 = (1 - alpha) / a0

        y = b0 * x + b1 * xn1 + b2 * xn2 - a1 * yn1 - a2 * yn2
        xn2 = xn1
        xn1 = x
        yn2 = yn1
        yn1 = y
        out[i] = y * gain

    return out


def _process_wav(wav_bytes):
    with wave.open(io.BytesIO(wav_bytes), "rb") as w:
        nch = w.getnchannels()
        width = w.getsampwidth()
        rate = w.getframerate()
        frames = w.getnframes()

        if width != 2:
            raise ValueError("expected 16-bit audio")
        if frames * nch > MAX_SAMPLES:
            raise ValueError("audio is too long (try a shorter clip)")

        raw = w.readframes(frames)

    pcm = array.array("h")
    pcm.frombytes(raw)

    amp = 10 ** (AMP_DB / 20.0)
    result = array.array("h", bytes(len(raw)))

    for ch in range(nch):
        chan = [s / 32768.0 for s in pcm[ch::nch]]
        # Audacity adds pi to the phase on the right channel
        extra = math.pi if ch % 2 == 1 else 0.0
        processed = _wahwah(chan, rate, extra)

        clipped = array.array(
            "h",
            (int(max(-1.0, min(1.0, v * amp)) * 32767) for v in processed),
        )
        result[ch::nch] = clipped

    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(nch)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(result.tobytes())

    return buf.getvalue()


async def _cc_job(tasks, env):
    resp = await pyfetch(
        "https://sync.api.cloudconvert.com/v2/jobs",
        method="POST",
        headers={
            "Authorization": f"Bearer {env.CLOUDCONVERT_KEY}",
            "Content-Type": "application/json",
        },
        body=json.dumps({"tasks": tasks}),
    )
    data = await resp.json()

    result = (data.get("data") or {}).get("tasks") or []
    for t in result:
        if t.get("status") == "error":
            raise RuntimeError(t.get("message") or "conversion failed")

    for t in result:
        if t.get("operation") == "export/url" and t.get("result"):
            return t["result"]["files"][0]["url"]

    raise RuntimeError("CloudConvert returned no output file")


async def _work_loud(interaction, env, attachment):
    try:
        # 1) decode anything -> 16-bit 44.1 kHz WAV
        wav_url = await _cc_job({
            "import": {"operation": "import/url", "url": attachment["url"]},
            "convert": {
                "operation": "convert",
                "input": "import",
                "output_format": "wav",
                "audio_codec": "pcm_s16le",
                "sample_rate": EXPORT_RATE,
            },
            "export": {"operation": "export/url", "input": "convert"},
        }, env)

        wav = await (await pyfetch(wav_url)).bytes()

        # 2) wahwah + 20 dB
        processed = _process_wav(wav)

        # 3) encode: OGG Vorbis, 44100 Hz, quality 1/10
        ogg_url = await _cc_job({
            "import": {
                "operation": "import/base64",
                "file": base64.b64encode(processed).decode(),
                "filename": "in.wav",
            },
            "convert": {
                "operation": "convert",
                "input": "import",
                "output_format": "ogg",
                "audio_codec": "vorbis",
                "audio_qscale": EXPORT_QUALITY,
                "sample_rate": EXPORT_RATE,
            },
            "export": {"operation": "export/url", "input": "convert"},
        }, env)

        out_bytes = await (await pyfetch(ogg_url)).bytes()

        if len(out_bytes) > MAX_BYTES:
            await _edit_original(
                interaction, "Result is too big to upload to Discord."
            )
            return

        base = attachment["filename"].rsplit(".", 1)[0]
        await _edit_original(
            interaction,
            "Applied **loud** (wahwah + 20 dB)",
            out_bytes,
            f"{base}_loud.ogg",
        )

    except Exception as exc:
        print(f"[method loud] error: {exc}")
        await _edit_original(interaction, f"Failed: `{exc}`")


def _ephemeral(text):
    return {"type": 4, "data": {"content": text, "flags": 64}}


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
