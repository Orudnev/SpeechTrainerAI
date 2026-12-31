#pragma once

#include "AudioBuffer.h"
#include "Threading.h"
#include "VoskApi.h"
#include <condition_variable>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>

using ResultCallback = void (*)(const char*, const char*, const char*, const char*, bool, int);

// One SpeechEngine owns one model, recognizer, queue, worker and immutable callback identity.
// Registry operations copy shared ownership under its mutex, then release the mutex before
// pushing audio, stopping/joining, or delivering callbacks.
class SpeechEngine {
public:
    SpeechEngine(std::string engineId, std::string sessionId, ResultCallback callback, VoskApi& api);
    ~SpeechEngine();
    bool start(const std::string& modelPath);
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
    bool startGrammar(const std::string& modelPath, const std::string& grammar);
#endif
    void pushAudio(const int16_t* data, size_t frames);
    void beginUtterance() { audioBuffer_.beginUtterance(); }
    void stop();
    void destroy();
private:
    enum class Lifecycle { CREATED, RUNNING, STOPPED, DESTROYED };
    void stopLocked();
    void recognitionLoop();
    void emit(const char* type, const std::string& text);
    std::string engineId_, sessionId_;
    ResultCallback callback_;
    VoskApi& api_;
    std::mutex inputMutex_;
    Lifecycle lifecycle_ = Lifecycle::CREATED;
    RecognitionThread recognition_;
    AudioBuffer audioBuffer_;
    VoskModel* model_ = nullptr;
    VoskRecognizer* recognizer_ = nullptr;
    bool startInternal(const std::string& modelPath, const std::string* grammar);
};

class SpeechEngineRegistry {
public:
    explicit SpeechEngineRegistry(VoskApi& api = realVoskApi()) : api_(api) {}
    bool init(ResultCallback callback);
    bool start(const std::string& engineId, const std::string& sessionId, const std::string& modelPath);
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
    bool startGrammar(const std::string& engineId, const std::string& sessionId, const std::string& modelPath, const std::string& grammar);
#endif
    void push(const std::string& engineId, const std::string& sessionId, const int16_t* data, size_t frames);
    void beginUtterance(const std::string& engineId, const std::string& sessionId);
    void stop(const std::string& engineId, const std::string& sessionId);
    void destroy(const std::string& engineId, const std::string& sessionId);
    void shutdown();
    bool isInitialized() const;
    size_t sessionCount() const;
private:
    static std::string key(const std::string& engineId, const std::string& sessionId);
    // Each operation that leaves mutex_ holding a session increments inFlightOperations_.
    // shutdown() closes admission, waits for those operations, swaps the registry, then
    // stops/joins sessions without mutex_. init() waits for that drain to finish.
    mutable std::mutex mutex_;
    std::condition_variable operationsDone_;
    std::map<std::string, std::shared_ptr<SpeechEngine>> sessions_;
    std::set<std::string> destroyingIdentities_;
    VoskApi& api_;
    ResultCallback callback_ = nullptr;
    bool initialized_ = false;
    bool shuttingDown_ = false;
    size_t inFlightOperations_ = 0;
    bool startInternal(const std::string& engineId, const std::string& sessionId, const std::string& modelPath, const std::string* grammar);
};
