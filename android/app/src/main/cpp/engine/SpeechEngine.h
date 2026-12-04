#pragma once
#include <atomic>
#include <string>
#include "EngineState.h"
#include "Threading.h"
#include "AudioBuffer.h"
#include <vosk_api.h>

class SpeechEngine {
public:
    static SpeechEngine& instance();

    bool init();
    void shutdown();
    void fullReset();
    bool isInitialized() const;
    bool loadModel(const std::string& path);
    bool startRecognition(const std::string& engineId, const std::string& sessionId);
    void stopRecognition(const std::string& sessionId = "");
    void resetRecognitionState();

    void pushAudio(const int16_t* data, size_t frames,
                   const std::string& engineId, const std::string& sessionId);

    EngineState getState() const;

    // callback setter (JNI layer will set this)
    void setResultCallback(void (*cb)(const char* engineId, const char* sessionId,
                                      const char* type, const char* text,
                                      bool isError, int errorCode));

private:
    SpeechEngine();

    void recognitionLoop(std::string engineId, std::string sessionId);

    std::atomic<EngineState> state_;
    RecognitionThread recognition_;
    AudioBuffer audioBuffer_;
    std::string modelPath_;
    VoskModel* model_ = nullptr;
    VoskRecognizer* recognizer_ = nullptr;
    std::string activeEngineId_;
    std::string activeSessionId_;

    void (*resultCallback_)(const char* engineId, const char* sessionId,
                            const char* type, const char* text,
                            bool isError, int errorCode) = nullptr;
};
