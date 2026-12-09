#pragma once
#include <vosk_api.h>

// Narrow seam around the Vosk C API so native lifecycle tests can use an in-process fake.
class VoskApi {
public:
    virtual ~VoskApi() = default;
    virtual VoskModel* modelNew(const char* path) = 0;
    virtual void modelFree(VoskModel* model) = 0;
    virtual VoskRecognizer* recognizerNew(VoskModel* model, float sampleRate) = 0;
#if defined(SPEECHTRAINER_GRAMMAR_DEBUG) || defined(SPEECHTRAINER_NATIVE_TEST)
    virtual VoskRecognizer* recognizerNewGrammar(VoskModel* model, float sampleRate, const char* grammar) = 0;
#endif
    virtual void recognizerFree(VoskRecognizer* recognizer) = 0;
    virtual void setMaxAlternatives(VoskRecognizer* recognizer, int alternatives) = 0;
    virtual void setWords(VoskRecognizer* recognizer, int words) = 0;
    virtual int acceptWaveform(VoskRecognizer* recognizer, const short* data, int length) = 0;
    virtual const char* result(VoskRecognizer* recognizer) = 0;
    virtual const char* partialResult(VoskRecognizer* recognizer) = 0;
    virtual const char* finalResult(VoskRecognizer* recognizer) = 0;
    virtual void reset(VoskRecognizer* recognizer) = 0;
    virtual void setLogLevel(int level) = 0;
};

VoskApi& realVoskApi();
