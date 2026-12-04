#include <jni.h>
#include "../engine/SpeechEngine.h"
#include <android/log.h>

#define LOG_TAG "SpeechTrainerJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

extern "C" {
static JavaVM* gJvm = nullptr;
static jclass gModuleClass = nullptr;
static jmethodID gOnResultMethod = nullptr;

void emitResultToJava(const char* engineId, const char* sessionId,
                      const char* type, const char* text,
                      bool isError, int errorCode) {
    JNIEnv* env = nullptr;
    bool attachedHere = false;
    if (gJvm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK) {
        if (gJvm->AttachCurrentThread(&env, nullptr) != JNI_OK) return;
        attachedHere = true;
    }

    jstring jengineId = env->NewStringUTF(engineId);
    jstring jsessionId = env->NewStringUTF(sessionId);
    jstring jtype = env->NewStringUTF(type);
    jstring jtext = env->NewStringUTF(text);
    env->CallStaticVoidMethod(
            gModuleClass,
            gOnResultMethod,
            jengineId,
            jsessionId,
            jtype,
            jtext,
            static_cast<jboolean>(isError),
            static_cast<jint>(errorCode)
    );
    env->DeleteLocalRef(jengineId);
    env->DeleteLocalRef(jsessionId);
    env->DeleteLocalRef(jtype);
    env->DeleteLocalRef(jtext);
    if (attachedHere) gJvm->DetachCurrentThread();
}

JNIEXPORT void JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativePushAudio(
        JNIEnv* env, jclass, jstring engineId, jstring sessionId, jshortArray data, jint frames) {
if (frames <= 0) return;
const char* cEngineId = env->GetStringUTFChars(engineId, nullptr);
const char* cSessionId = env->GetStringUTFChars(sessionId, nullptr);
jshort* pcm = env->GetShortArrayElements(data, nullptr);
if (cEngineId != nullptr && cSessionId != nullptr && pcm != nullptr) {
SpeechEngine::instance().pushAudio(
reinterpret_cast<int16_t*>(pcm),
frames,
                cEngineId,
cSessionId
);
}
if (pcm != nullptr) env->ReleaseShortArrayElements(data, pcm, JNI_ABORT);
if (cSessionId != nullptr) env->ReleaseStringUTFChars(sessionId, cSessionId);
if (cEngineId != nullptr) env->ReleaseStringUTFChars(engineId, cEngineId);
}

JNIEXPORT jboolean JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeInit(
        JNIEnv* env, jclass clazz) {

    gModuleClass = (jclass)env->NewGlobalRef(clazz);
    gOnResultMethod = env->GetStaticMethodID(
            clazz,
            "onNativeResult",
            "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZI)V"
    );

    SpeechEngine::instance().setResultCallback(emitResultToJava);
    return SpeechEngine::instance().init();
}

JNIEXPORT void JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeShutdown(
        JNIEnv*, jclass) {
SpeechEngine::instance().shutdown();
}

JNIEXPORT void JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeFullReset(
        JNIEnv*, jclass) {
    SpeechEngine::instance().fullReset();
}

JNIEXPORT jboolean JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeIsInitialized(
        JNIEnv*, jclass) {
    return SpeechEngine::instance().isInitialized();
}

JNIEXPORT jboolean JNICALL
        Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeLoadModel(
        JNIEnv* env, jclass, jstring path) {
const char* cpath = env->GetStringUTFChars(path, nullptr);
bool ok = SpeechEngine::instance().loadModel(cpath);
env->ReleaseStringUTFChars(path, cpath);
return ok;
}

JNIEXPORT jboolean JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStartRecognition(
        JNIEnv* env, jclass, jstring engineId, jstring sessionId) {
    const char* cEngineId = env->GetStringUTFChars(engineId, nullptr);
    const char* cSessionId = env->GetStringUTFChars(sessionId, nullptr);
    const bool started = cEngineId != nullptr && cSessionId != nullptr
            && SpeechEngine::instance().startRecognition(cEngineId, cSessionId);
    if (cSessionId != nullptr) env->ReleaseStringUTFChars(sessionId, cSessionId);
    if (cEngineId != nullptr) env->ReleaseStringUTFChars(engineId, cEngineId);
    return started;
}

JNIEXPORT void JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStopRecognition(
        JNIEnv* env, jclass, jstring sessionId) {
    const char* cSessionId = sessionId == nullptr ? nullptr : env->GetStringUTFChars(sessionId, nullptr);
    SpeechEngine::instance().stopRecognition(cSessionId == nullptr ? "" : cSessionId);
    if (cSessionId != nullptr) env->ReleaseStringUTFChars(sessionId, cSessionId);
}

JNIEXPORT jstring JNICALL
Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeGetEngineState(
        JNIEnv* env, jclass) {
    auto state = SpeechEngine::instance().getState();
    return env->NewStringUTF(toString(state));
}

JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
    gJvm = vm;
    return JNI_VERSION_1_6;
}



}
