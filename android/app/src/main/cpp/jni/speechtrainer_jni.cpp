#include <jni.h>
#include "../engine/SpeechEngine.h"
#include <android/log.h>
#include <algorithm>
#include <cstring>
#include <mutex>
#include <string>

static JavaVM* gJvm=nullptr;
static jclass gModuleClass=nullptr;
static jmethodID gOnResult=nullptr;
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
static jclass gDebugCallbackClass=nullptr;
static jmethodID gOnDebugResult=nullptr;
#endif
static std::mutex gCallbackMutex;
static SpeechEngineRegistry gRegistry;
static void emitResult(const char* e,const char* s,const char* t,const char* text,bool error,int code){
    JNIEnv* env=nullptr;bool attached=false;if(!gJvm||!e||!s||!t||!text)return;
    jint state=gJvm->GetEnv(reinterpret_cast<void**>(&env),JNI_VERSION_1_6);
    if(state==JNI_EDETACHED){if(gJvm->AttachCurrentThread(&env,nullptr)!=JNI_OK)return;attached=true;}
    else if(state!=JNI_OK)return;
    jclass cls; jmethodID method;
    {std::lock_guard<std::mutex> l(gCallbackMutex);cls=gModuleClass;method=gOnResult;}
    bool debugEvent=false;
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
    debugEvent=std::strncmp(e,"vosk-wav-debug-",15)==0;
#endif
    if(debugEvent){
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
        jclass debugClass; jmethodID debugMethod;
        {std::lock_guard<std::mutex> l(gCallbackMutex);debugClass=gDebugCallbackClass;debugMethod=gOnDebugResult;}
        if(debugClass&&debugMethod){jstring je=env->NewStringUTF(e),js=nullptr,jt=nullptr,jx=nullptr;
            if(!env->ExceptionCheck())js=env->NewStringUTF(s);
            if(!env->ExceptionCheck())jt=env->NewStringUTF(t);
            if(!env->ExceptionCheck())jx=env->NewStringUTF(text);
            if(!env->ExceptionCheck()&&je&&js&&jt&&jx)env->CallStaticVoidMethod(debugClass,debugMethod,je,js,jt,jx,(jboolean)error,(jint)code);
            if(env->ExceptionCheck())env->ExceptionClear();
            if(je)env->DeleteLocalRef(je);if(js)env->DeleteLocalRef(js);if(jt)env->DeleteLocalRef(jt);if(jx)env->DeleteLocalRef(jx);
        }
#endif
    } else if(cls&&method){jstring je=env->NewStringUTF(e),js=nullptr,jt=nullptr,jx=nullptr;
        if(!env->ExceptionCheck())js=env->NewStringUTF(s);
        if(!env->ExceptionCheck())jt=env->NewStringUTF(t);
        if(!env->ExceptionCheck())jx=env->NewStringUTF(text);
        if(!env->ExceptionCheck()&&je&&js&&jt&&jx)env->CallStaticVoidMethod(cls,method,je,js,jt,jx,(jboolean)error,(jint)code);
        if(env->ExceptionCheck())env->ExceptionClear();
        if(je)env->DeleteLocalRef(je);if(js)env->DeleteLocalRef(js);if(jt)env->DeleteLocalRef(jt);if(jx)env->DeleteLocalRef(jx);
    }
    if(attached)gJvm->DetachCurrentThread();
}
static bool str(JNIEnv*e,jstring s,std::string* out){if(!s||!out)return false;const char*p=e->GetStringUTFChars(s,nullptr);if(!p){if(e->ExceptionCheck())e->ExceptionClear();return false;}try{out->assign(p);}catch(...){e->ReleaseStringUTFChars(s,p);if(e->ExceptionCheck())e->ExceptionClear();return false;}e->ReleaseStringUTFChars(s,p);if(e->ExceptionCheck()){e->ExceptionClear();return false;}return !out->empty();}
extern "C" {
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeInit(JNIEnv* env,jclass clazz){
    if(!clazz)return JNI_FALSE;
    jmethodID method=env->GetStaticMethodID(clazz,"onNativeResult","(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZI)V");
    if(!method||env->ExceptionCheck()){env->ExceptionClear();return JNI_FALSE;}
    {std::lock_guard<std::mutex> l(gCallbackMutex);
        if(!gModuleClass){gModuleClass=(jclass)env->NewGlobalRef(clazz);if(!gModuleClass||env->ExceptionCheck()){env->ExceptionClear();gModuleClass=nullptr;return JNI_FALSE;}}
        gOnResult=method;
    }
    try{return gRegistry.init(emitResult)?JNI_TRUE:JNI_FALSE;}catch(...){return JNI_FALSE;}
}
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStartRecognition(JNIEnv*e,jclass,jstring ei,jstring si,jstring path){std::string engine,session,model;if(!str(e,ei,&engine)||!str(e,si,&session)||!str(e,path,&model))return JNI_FALSE;try{return gRegistry.start(engine,session,model)?JNI_TRUE:JNI_FALSE;}catch(...){return JNI_FALSE;}}
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
JNIEXPORT void JNICALL Java_com_speechtrainerai_asr_VoskGrammarDebugSession_nativeRegisterCallback(JNIEnv*env,jclass clazz){jmethodID method=env->GetStaticMethodID(clazz,"onNativeResult","(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;ZI)V");if(!method||env->ExceptionCheck()){env->ExceptionClear();return;}jclass global=(jclass)env->NewGlobalRef(clazz);if(!global||env->ExceptionCheck()){env->ExceptionClear();return;}std::lock_guard<std::mutex>l(gCallbackMutex);if(gDebugCallbackClass)env->DeleteGlobalRef(gDebugCallbackClass);gDebugCallbackClass=global;gOnDebugResult=method;}
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_asr_VoskGrammarDebugSession_nativeStartGrammarRecognition(JNIEnv*e,jclass,jstring ei,jstring si,jstring path,jstring grammarValue){std::string engine,session,model,grammar;if(!str(e,ei,&engine)||!str(e,si,&session)||!str(e,path,&model)||!str(e,grammarValue,&grammar))return JNI_FALSE;try{return gRegistry.startGrammar(engine,session,model,grammar)?JNI_TRUE:JNI_FALSE;}catch(...){return JNI_FALSE;}}
#endif
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativePushAudio(JNIEnv*e,jclass,jstring ei,jstring si,jshortArray data,jint frames){std::string engine,session;if(!data||frames<=0||!str(e,ei,&engine)||!str(e,si,&session))return;jsize len=e->GetArrayLength(data);if(e->ExceptionCheck()){e->ExceptionClear();return;}if(frames!=len)return;jshort* p=e->GetShortArrayElements(data,nullptr);if(!p){if(e->ExceptionCheck())e->ExceptionClear();return;}try{gRegistry.push(engine,session,reinterpret_cast<int16_t*>(p),frames);}catch(...){}e->ReleaseShortArrayElements(data,p,JNI_ABORT);if(e->ExceptionCheck())e->ExceptionClear();}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeStopRecognition(JNIEnv*e,jclass,jstring ei,jstring si){std::string engine,session;if(!str(e,ei,&engine)||!str(e,si,&session))return;try{gRegistry.stop(engine,session);}catch(...){}}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeDestroySession(JNIEnv*e,jclass,jstring ei,jstring si){std::string engine,session;if(!str(e,ei,&engine)||!str(e,si,&session))return;try{gRegistry.destroy(engine,session);}catch(...){}}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeBeginUtterance(JNIEnv* env,jclass,jstring ei,jstring si){
    std::string engine, session;
    if (!str(env,ei,&engine) || !str(env,si,&session)) return;
    try { gRegistry.beginUtterance(engine,session); } catch(...) {}
}
JNIEXPORT void JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeShutdown(JNIEnv*,jclass){try{gRegistry.shutdown();}catch(...){}}
JNIEXPORT jboolean JNICALL Java_com_speechtrainerai_rn_1java_1connector_RnJavaConnectorModule_nativeIsInitialized(JNIEnv*,jclass){return gRegistry.isInitialized()?JNI_TRUE:JNI_FALSE;}
JNIEXPORT void JNICALL JNI_OnUnload(JavaVM*vm,void*){gRegistry.shutdown();JNIEnv*e=nullptr;if(vm->GetEnv((void**)&e,JNI_VERSION_1_6)==JNI_OK){std::lock_guard<std::mutex>l(gCallbackMutex);if(gModuleClass)e->DeleteGlobalRef(gModuleClass);gModuleClass=nullptr;gOnResult=nullptr;
#ifdef SPEECHTRAINER_GRAMMAR_DEBUG
if(gDebugCallbackClass)e->DeleteGlobalRef(gDebugCallbackClass);gDebugCallbackClass=nullptr;gOnDebugResult=nullptr;
#endif
}gJvm=nullptr;}
JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM*vm,void*){gJvm=vm;return JNI_VERSION_1_6;}
}
