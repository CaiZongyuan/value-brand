#include <jni.h>
#include <neutts.h>
#include <algorithm>
#include <memory>
#include <string>
#include <vector>

namespace {
std::string utf8(JNIEnv *env, jbyteArray bytes) {
    std::string value(env->GetArrayLength(bytes), '\0');
    env->GetByteArrayRegion(bytes, 0, value.size(), reinterpret_cast<jbyte *>(value.data()));
    return value;
}

struct Cancellation {
    JNIEnv *env;
    jobject flag;
    jmethodID get;
};

int keepSpeaking(const float *, size_t, void *user) {
    auto *task = static_cast<Cancellation *>(user);
    return !task->env->CallBooleanMethod(task->flag, task->get);
}
} // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_com_valuebrand_app_SpeechEngine_open(JNIEnv *env, jobject, jbyteArray directory) {
    const auto root = utf8(env, directory);
    const auto data = root + "/neutts-data";
    auto options = neutts_options_default();
    options.telemetry = 0;
    options.data_dir = data.c_str();
    neutts_model *model = nullptr;
    if (neutts_model_open((root + "/neutts-backbone-q8_0.gguf").c_str(),
                          (root + "/neutts-decoder-q8_0.gguf").c_str(), &options, &model) != NEUTTS_OK) return 0;
    return reinterpret_cast<jlong>(model);
}

extern "C" JNIEXPORT void JNICALL
Java_com_valuebrand_app_SpeechEngine_close(JNIEnv *, jobject, jlong handle) {
    neutts_model_close(reinterpret_cast<neutts_model *>(handle));
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_valuebrand_app_SpeechEngine_encode(JNIEnv *env, jobject, jlong handle, jbyteArray encoder,
                                           jfloatArray samples, jbyteArray transcript, jbyteArray language,
                                           jbyteArray output) {
    std::vector<float> pcm(env->GetArrayLength(samples));
    env->GetFloatArrayRegion(samples, 0, pcm.size(), pcm.data());
    return neutts_voice_create(reinterpret_cast<neutts_model *>(handle), utf8(env, encoder).c_str(),
                               pcm.data(), pcm.size(), NEUTTS_SAMPLE_RATE, utf8(env, transcript).c_str(),
                               utf8(env, language).c_str(), utf8(env, output).c_str()) == NEUTTS_OK;
}

extern "C" JNIEXPORT jshortArray JNICALL
Java_com_valuebrand_app_SpeechEngine_render(JNIEnv *env, jobject, jlong handle, jbyteArray file,
                                           jbyteArray transcript, jbyteArray referenceLanguage,
                                           jbyteArray text, jbyteArray language, jobject cancelled) {
    auto *model = reinterpret_cast<neutts_model *>(handle);
    auto prompt = utf8(env, transcript);
    auto source = utf8(env, referenceLanguage);
    const auto target = utf8(env, language);
    // English reads the Mandarin prompt's tone numbers as extra words.
    if (source == "zh" && target == "en") {
        char *pinyin = nullptr;
        if (neutts_normalise(model, prompt.c_str(), "zh", &pinyin) != NEUTTS_OK) return nullptr;
        prompt = pinyin;
        neutts_string_free(pinyin);
        for (size_t i = prompt.size(); i > 1; --i) {
            if (prompt[i-1] >= '1' && prompt[i-1] <= '5' && prompt[i-2] >= 'a' && prompt[i-2] <= 'z')
                prompt.erase(i-1, 1);
        }
        source = "en";
    }
    neutts_voice *rawVoice = nullptr;
    if (neutts_voice_open(model, utf8(env, file).c_str(), prompt.c_str(), source.c_str(), &rawVoice) != NEUTTS_OK)
        return nullptr;
    std::unique_ptr<neutts_voice, decltype(&neutts_voice_close)> voice(rawVoice, neutts_voice_close);
    Cancellation task {env, cancelled, env->GetMethodID(env->GetObjectClass(cancelled), "get", "()Z")};
    neutts_audio *rawAudio = nullptr;
    auto status = neutts_synthesize_stream(model, voice.get(), utf8(env, text).c_str(), target.c_str(), 0,
                                          keepSpeaking, &task, &rawAudio);
    std::unique_ptr<neutts_audio, decltype(&neutts_audio_free)> audio(rawAudio, neutts_audio_free);
    if (status != NEUTTS_OK || !audio || neutts_audio_cut_short(audio.get())) return nullptr;
    size_t count = 0;
    const float *samples = neutts_audio_samples(audio.get(), &count);
    if (!samples || !count || count > NEUTTS_SAMPLE_RATE * 30) return nullptr;
    std::vector<jshort> pcm(count);
    for (size_t i = 0; i < count; ++i) pcm[i] = static_cast<jshort>(std::clamp(samples[i], -1.f, 1.f) * 32767);
    auto result = env->NewShortArray(count);
    if (result) env->SetShortArrayRegion(result, 0, count, pcm.data());
    return result;
}
