"""Run the local NeuTTS Mini host with Vivian's two preset voices kept in memory."""

import io
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import soundfile as sf
from flask import Response, abort, request


def load_mandarin(host, data: Path):
    from neutts import NeuTTSMini

    models = data / 'neutts-plain750-v1'
    subprocess.run(['node', Path(__file__).with_name('neutts-model.mjs'), host.ROOT / 'models', models], check=True)
    host.tts.close()
    host.tts = NeuTTSMini(str(models), language='zh', seed=42, telemetry=False)
    original_runs = host.language_runs

    # Keep Mandarin and English in one inference, including for uploaded reference voices.
    def runs(text):
        if re.search(r'[一-鿿]', text):
            yield 'zh', text
        else:
            yield from original_runs(text)

    host.language_runs = runs


def serve(host, folder: Path):
    transcript = (folder / 'transcript.txt').read_text(encoding='utf-8').strip()
    presets = {}
    for name in ('katy', 'rick'):
        recording = (folder / (name + '.wav')).read_bytes()
        samples = sf.read(io.BytesIO(recording), dtype='float32')
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / 'voice.mtv'
            host.tts.add_voice(name, samples, transcript, 'zh', save_as=path)
            host.add_english_prompt(host.tts, name, path, transcript)
        presets[recording] = name

    @host.app.before_request
    def preset():
        if request.endpoint != 'synthesize' or request.method != 'POST':
            return None
        if request.origin and request.origin != request.host_url.rstrip('/'):
            abort(403)
        if request.form.get('language') != 'zh' or request.form.get('transcript') != transcript:
            return None
        upload = request.files.get('reference')
        if not upload:
            return None
        # Exact matches only. Changed recordings and private voices follow the host's normal request lifecycle.
        speaker = presets.get(upload.read())
        upload.seek(0)
        if not speaker:
            return None
        text = request.form.get('text', '').strip()
        if not 0 < len(text) <= host.MAX_CHARS:
            abort(400)
        runs = list(host.language_runs(text))
        mixed = any(language == 'en' for language, _ in runs)
        output = io.BytesIO()
        try:
            with host.inference_lock, sf.SoundFile(
                output, mode='w', samplerate=host.tts.sample_rate, channels=1, format='WAV', subtype='PCM_16'
            ) as audio:
                parts = host.mixed_segments(runs, speaker) if mixed else host.segments(text, speaker, 'zh')
                for part in parts:
                    audio.write(part)
        except ValueError:
            abort(400)
        return Response(output.getvalue(), mimetype='audio/wav', headers={'Cache-Control': 'no-store'})

    host.serve(host.app, host='127.0.0.1', port=7860)


if __name__ == '__main__':
    source = Path(sys.argv[1]).resolve(strict=True)
    if source.name != 'app.py':
        raise ValueError('Pass the path to the NeuTTS Mini service app.py')
    os.environ['NEUTTS_MIXED_SPEECH'] = '1'
    sys.path.insert(0, str(source.parent))
    import app

    data = Path(os.getenv('DATA_DIR', '.data'))
    load_mandarin(app, data)
    serve(app, Path(os.getenv('VALUE_BRAND_VOICE_DIR', data / 'voices')))
