#include "SpeechEngine.h"
#include <android/log.h>
#include <chrono>

#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, "SpeechEngine", __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, "SpeechEngine", __VA_ARGS__)

static long long monotonicMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now().time_since_epoch()).count();
}

SpeechEngine::SpeechEngine()
        : state_(EngineState::UNINITIALIZED) {}

void SpeechEngine::pushAudio(const int16_t* data, size_t frames,
                             const std::string& engineId, const std::string& sessionId) {
    if (state_ != EngineState::RECOGNIZING || engineId != activeEngineId_
            || sessionId != activeSessionId_) return;
    audioBuffer_.push(data, frames);
}

SpeechEngine& SpeechEngine::instance() {
    static SpeechEngine engine;
    return engine;
}

bool SpeechEngine::init() {
    vosk_set_log_level(0);
    if (state_ != EngineState::UNINITIALIZED) {
        LOGI("init() called again, ignoring");
        return true; // <-- ВАЖНО
    }

    LOGI("Engine initialized");
    state_ = EngineState::INITIALIZED;
    return true;
}

void SpeechEngine::shutdown() {

    LOGI("Engine shutdown requested");

    stopRecognition();

    if (recognizer_) {
        vosk_recognizer_free(recognizer_);
        recognizer_ = nullptr;
    }

    if (model_) {
        vosk_model_free(model_);
        model_ = nullptr;
    }

    state_ = EngineState::UNINITIALIZED;

    LOGI("Engine fully shutdown");
}

void SpeechEngine::fullReset() {

    LOGI("FULL RESET requested");

    // 1) Stop recognition thread
    stopRecognition();

    // 2) Clear audio buffer
    audioBuffer_.clear();

    // 3) Destroy recognizer completely
    if (recognizer_) {
        vosk_recognizer_free(recognizer_);
        recognizer_ = nullptr;
    }

    // 4) Recreate recognizer fresh (if model loaded)
    if (model_) {

        recognizer_ = vosk_recognizer_new(model_, 16000.0f);

        vosk_recognizer_set_max_alternatives(recognizer_, 0);
        vosk_recognizer_set_words(recognizer_, 1);

        state_ = EngineState::MODEL_LOADED;

        LOGI("Recognizer recreated successfully");
    }

    LOGI("FULL RESET done");
}


bool SpeechEngine::isInitialized() const {
    return state_ != EngineState::UNINITIALIZED;
}

bool SpeechEngine::loadModel(const std::string& path) {

    LOGI("loadModel() requested path=%s, current modelPath_=%s, model ptr=%p",
         path.c_str(), modelPath_.c_str(), model_);

    if (path.empty()) {
        LOGE("loadModel() failed: empty model path");
        return false;
    }

    if (model_ != nullptr && modelPath_ == path) {
        LOGI("Model already loaded for path=%s, reusing current model", path.c_str());
        return true;
    }

    if (model_ != nullptr) {
        LOGI("Switching model from %s to %s", modelPath_.c_str(), path.c_str());

        // Ensure no recognition thread is using the current recognizer/model.
        stopRecognition();

        if (recognizer_) {
            vosk_recognizer_free(recognizer_);
            recognizer_ = nullptr;
        }

        vosk_model_free(model_);
        model_ = nullptr;
        modelPath_.clear();
    }

    LOGI("Loading Vosk model from: %s", path.c_str());

    model_ = vosk_model_new(path.c_str());
    if (!model_) {
        LOGE("vosk_model_new failed (bad path?)");
        return false;
    }

    recognizer_ = vosk_recognizer_new(model_, 16000.0f);
    if (!recognizer_) {
        LOGE("vosk_recognizer_new failed");
        return false;
    }

    vosk_recognizer_set_max_alternatives(recognizer_, 0);
    vosk_recognizer_set_words(recognizer_, 1);

    modelPath_ = path;

    state_ = EngineState::MODEL_LOADED;

    LOGI("Vosk model loaded OK, modelPath_=%s, model ptr=%p", modelPath_.c_str(), model_);
    return true;
}


EngineState SpeechEngine::getState() const {
    return state_;
}
#include <chrono>

void SpeechEngine::setResultCallback(void (*cb)(const char*, const char*, const char*, const char*, bool, int)) {
    resultCallback_ = cb;
}

bool SpeechEngine::startRecognition(const std::string& engineId, const std::string& sessionId) {
    LOGI("startRecognition() with state=%s, modelPath_=%s, model ptr=%p, recognizer ptr=%p",
         toString(state_), modelPath_.c_str(), model_, recognizer_);

    if (state_ == EngineState::RECOGNIZING) {
        const bool sameSession = engineId == activeEngineId_ && sessionId == activeSessionId_;
        LOGI("startRecognition() already running; sameSession=%d", sameSession);
        return sameSession;
    }

    if (state_ != EngineState::MODEL_LOADED) {
        LOGE("startRecognition() invalid state");
        return false;
    }

    audioBuffer_.clear();
    if (recognizer_) vosk_recognizer_reset(recognizer_);
    recognition_.drainPending = false;

    activeEngineId_ = engineId;
    activeSessionId_ = sessionId;
    const std::string callbackEngineId = engineId;
    const std::string callbackSessionId = sessionId;

    recognition_.running = true;
    recognition_.worker = std::thread([this, callbackEngineId, callbackSessionId]() {
        recognitionLoop(callbackEngineId, callbackSessionId);
    });

    state_ = EngineState::RECOGNIZING;
    return true;
}

void SpeechEngine::stopRecognition(const std::string& sessionId) {

    LOGI("stopRecognition() requested");

    if (!sessionId.empty() && !activeSessionId_.empty() && sessionId != activeSessionId_) {
        LOGI("Ignoring stale stopRecognition() for sessionId=%s", sessionId.c_str());
        return;
    }
    const std::string callbackEngineId = activeEngineId_;
    const std::string callbackSessionId = activeSessionId_;

    // Java closes forwarding before this call. Drain accepted PCM before finalizing.
    const auto drainStarted = std::chrono::steady_clock::now();
    if (recognition_.worker.joinable()) {
        const size_t queuedFrames = audioBuffer_.size();
        const long long drainBudgetMs = std::min<long long>(
                30000, 2000 + (static_cast<long long>(queuedFrames) * 3000 / 16000));
        recognition_.drainDeadlineMs = monotonicMillis() + drainBudgetMs;
        recognition_.drainPending = true;
        recognition_.running = false;
        recognition_.worker.join();
    }

    const size_t framesLeft = audioBuffer_.size();
    if (framesLeft > 0) LOGE("Recognition drain deadline reached; dropping %zu queued frames", framesLeft);
    audioBuffer_.clear();

    // 2) Flush final result from Vosk
    if (recognizer_) {

        const char* finalJson = vosk_recognizer_final_result(recognizer_);

        LOGI("Final result JSON: %s", finalJson);

        // Extract "text" field (temporary simple parser)
        std::string json = finalJson;

        auto pos = json.find("\"text\"");
        if (pos != std::string::npos) {

            auto q1 = json.find("\"", pos + 6);
            auto q2 = json.find("\"", q1 + 1);

            if (q1 != std::string::npos && q2 != std::string::npos) {

                std::string finalText =
                        json.substr(q1 + 1, q2 - q1 - 1);

                if (!finalText.empty() && resultCallback_) {

                    resultCallback_(callbackEngineId.c_str(), callbackSessionId.c_str(),
                                    "final", finalText.c_str(), false, 0);
                }
            }
        }

        // 3) Reset recognizer for next session
        vosk_recognizer_reset(recognizer_);
    }

    // 4) Update engine state
    if (state_ == EngineState::RECOGNIZING) {
        state_ = EngineState::MODEL_LOADED;
    }

    const auto drainMs = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - drainStarted).count();
    LOGI("Recognition queue drain/finalization took %lld ms", static_cast<long long>(drainMs));
    LOGI("stopRecognition() done");
}

void SpeechEngine::resetRecognitionState() {
    stopRecognition();
    audioBuffer_.clear();
    if (recognizer_) vosk_recognizer_reset(recognizer_);
    if (model_) state_ = EngineState::MODEL_LOADED;
}

void SpeechEngine::recognitionLoop(std::string engineId, std::string sessionId) {

    LOGI("Recognition thread started");

    int16_t tmp[4000]; // ~250ms audio
    std::string lastPartial;

    while (recognition_.running || recognition_.drainPending) {

        size_t frames = audioBuffer_.pop(tmp, 4000);

        if (frames > 0 && recognizer_) {

            int accepted = vosk_recognizer_accept_waveform_s(
                    recognizer_,
                    tmp,
                    frames
            );

            if (accepted) {
                // FINAL
                const char* resJson = vosk_recognizer_result(recognizer_);
                std::string json = resJson;

                auto pos = json.find("\"text\"");
                if (pos != std::string::npos) {

                    auto q1 = json.find("\"", pos + 6);
                    auto q2 = json.find("\"", q1 + 1);

                    std::string finalText =
                            json.substr(q1 + 1, q2 - q1 - 1);

                    if (!finalText.empty() && resultCallback_) {

                        resultCallback_(engineId.c_str(), sessionId.c_str(),
                                        "final", finalText.c_str(), false, 0);
                    }
                }

                lastPartial.clear();
            }
            else {
                // PARTIAL
                const char* partialJson =
                        vosk_recognizer_partial_result(recognizer_);

                std::string json = partialJson;

                auto pos = json.find("\"partial\"");
                if (pos != std::string::npos) {

                    auto q1 = json.find("\"", pos + 9);
                    auto q2 = json.find("\"", q1 + 1);

                    std::string partialText =
                            json.substr(q1 + 1, q2 - q1 - 1);

                    if (partialText.empty()) {
                        continue; // <-- НЕ return!
                    }

                    if (partialText == lastPartial) {
                        continue; // no spam
                    }

                    lastPartial = partialText;

                    if (resultCallback_) {

                        resultCallback_(engineId.c_str(), sessionId.c_str(),
                                        "partial", partialText.c_str(), false, 0);
                    }
                }
            }
        }

        if (!recognition_.running) {
            if (audioBuffer_.size() == 0) {
                recognition_.drainPending = false;
                break;
            }
            if (monotonicMillis() >= recognition_.drainDeadlineMs) {
                LOGE("Recognition queue drain timed out");
                recognition_.drainPending = false;
                break;
            }
        }
        if (frames == 0) std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }

    LOGI("Recognition thread stopped");
}

