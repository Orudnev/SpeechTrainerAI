#pragma once

#include "AudioBuffer.h"
#include "Threading.h"
#include <vosk_api.h>
#include <atomic>
#include <map>
#include <memory>
#include <mutex>
#include <string>

using ResultCallback = void (*)(const char*, const char*, const char*, const char*, bool, int);

// One SpeechEngine owns one model, recognizer, queue, worker and immutable callback identity.
// Registry operations copy shared ownership under its mutex, then release the mutex before
// pushing audio, stopping/joining, or delivering callbacks.
class SpeechEngine {
public:
    SpeechEngine(std::string engineId, std::string sessionId, ResultCallback callback);
    ~SpeechEngine();
    bool start(const std::string& modelPath);
    void pushAudio(const int16_t* data, size_t frames);
    void stop();
private:
    void recognitionLoop();
    void emit(const char* type, const std::string& text);
    std::string engineId_, sessionId_;
    ResultCallback callback_;
    std::mutex inputMutex_;
    std::atomic<bool> started_{false};
    RecognitionThread recognition_;
    AudioBuffer audioBuffer_;
    VoskModel* model_ = nullptr;
    VoskRecognizer* recognizer_ = nullptr;
};

class SpeechEngineRegistry {
public:
    bool init(ResultCallback callback);
    bool start(const std::string& engineId, const std::string& sessionId, const std::string& modelPath);
    void push(const std::string& engineId, const std::string& sessionId, const int16_t* data, size_t frames);
    void stop(const std::string& engineId, const std::string& sessionId);
    void destroy(const std::string& engineId, const std::string& sessionId);
    void shutdown();
    bool isInitialized() const;
private:
    static std::string key(const std::string& engineId, const std::string& sessionId);
    mutable std::mutex mutex_;
    std::map<std::string, std::shared_ptr<SpeechEngine>> sessions_;
    ResultCallback callback_ = nullptr;
    bool initialized_ = false;
};
